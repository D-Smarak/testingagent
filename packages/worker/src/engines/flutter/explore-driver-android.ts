/**
 * W10 X0.3 — the Android `ExploreDriver`: `DeviceBroker` (adb, fail-closed allowlist) + `FlutterBridge` (in-app VM
 * service). Every adb command the mobile explorer issues lives here (moved verbatim from `explore.ts`); the core loop,
 * the passes and the report only talk to this adapter.
 */
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {ADB_TEXT, PERMISSION_GROUPS, peerStepDecision, stagingTapRefusal, realControlTexts, STAGING_CREDENTIAL_FIELD, stagingTextEntryRefusal, type PeerContext} from '../../../../contracts/src/index.ts';
import {stagingForbiddenBoxes, stagingTapPointRefusal, type TapBox} from './explore-staging-tap.ts';
import {androidCapture, deviceGone, deviceReady} from '../../android/adb.ts';
import type {DeviceBroker} from '../../android/broker.ts';
import {bounds, keyboardState, parseStatusBarPx, safeShotCropFilter, type Bounds} from '../../android/diagnostics.ts';
import {routesFromLog} from '../../android/flow-outcomes.ts';
import {FlutterBridge, imeFromSnapshot, summarizeUiHealth, type BridgeSnapshot, type BridgeStepSnapshot, type BridgeUiHealth} from '../../android/flutter-bridge.ts';
import {evidence, run} from '../../runtime.ts';
import {classifyCrash, isAppCrashKind} from './crash-classifier.ts';
import type {DriverActContext, DriverActResult, DriverDefect, DriverObservation, DriverScreenshot, EvidenceShooter, ExploreDriver, SavedScreenshot} from './explore-driver.ts';
import {
  abstractStateHash,
  extractBridgeActions,
  extractPlatformActions,
  normalizeRoute,
  pullToRefreshCoords,
  type ExploreAction,
  type ExploreStepAction,
  type PlatformNode,
  type ScreenSize,
} from './explore-graph.ts';
import {describeControl, safeLabel} from './finding-text.ts';

const decodeXml = (text: string) => text.replace(/&(amp|quot|apos|lt|gt);/g, (_, name) =>
  ({amp: '&', quot: '"', apos: "'", lt: '<', gt: '>'})[name as 'amp']);
const intersects = (a: Bounds, b: Bounds) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Display size for action geometry, plus the real status bar height (X0.2) for the physical-device screenshot crop. */
export async function readDisplaySize(broker: DeviceBroker): Promise<{screen: ScreenSize; statusBarPx?: number}> {
  const r = await broker.adb(['shell', 'dumpsys', 'window', 'displays'], {timeout: 5000}).catch(() => undefined);
  const out = r?.stdout ?? '';
  const m = /\bcur=(\d+)x(\d+)\b/.exec(out) ?? /\binit=(\d+)x(\d+)\b/.exec(out);
  const width = m ? Number(m[1]) : 720;
  const height = m ? Number(m[2]) : 1280;
  return {screen: {width: width > 100 ? width : 720, height: height > 100 ? height : 1280}, statusBarPx: parseStatusBarPx(out)};
}

/** Nodes of the granted package from a `uiautomator dump` (pure; the uiautomator fallback's only input). */
export function parsePlatformNodes(xml: string, pkg: string | null): PlatformNode[] {
  return [...xml.matchAll(/<node\s+([^>]+)>/g)].flatMap(([, source]) => {
    const attrs = Object.fromEntries([...source.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, decodeXml(value)]));
    const box = bounds(attrs.bounds ?? '');
    return box && attrs.package === pkg ? [{
      box,
      labels: [attrs.text, attrs['content-desc'], attrs.hint].filter(Boolean),
      id: attrs['resource-id'],
      className: attrs.class,
      focused: attrs.focused === 'true',
    }] : [];
  });
}

async function readPlatformNodes(broker: DeviceBroker, signal?: AbortSignal, attempts = 3): Promise<PlatformNode[]> {
  let xml = '';
  for (let i = 0; i < attempts; i++) {
    const dump = await broker.adb(['shell', '-tt', 'uiautomator', 'dump', '/dev/tty'], {timeout: 12000}).catch(() => undefined);
    if (dump?.code === 0 && dump.stdout.includes('</hierarchy>')) { xml = dump.stdout; break; }
    if (i + 1 < attempts) await delay(500 * (i + 1), undefined, {signal});
  }
  if (!xml) return [];
  return parsePlatformNodes(xml, broker.pkg);
}

/**
 * Capture screenshot safely: directly on TestingAgent-owned emulators; on physical devices crop the top status bar
 * (its real height when the display reports it, else a fail-safe 8%) so owner notifications are never persisted.
 */
async function captureSafeShot(broker: DeviceBroker, dir: string, name: string, isEmulator: boolean, crop: {screen: ScreenSize; statusBarPx?: number}, signal?: AbortSignal) {
  const safeName = name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  if (isEmulator) return androidCapture(broker, dir, safeName).catch(() => undefined);
  const rawName = 'raw-' + safeName;
  const raw = await androidCapture(broker, dir, rawName).catch(() => undefined);
  if (!raw?.path) return undefined;
  const cropped = path.join(dir, safeName);
  try {
    const r = await run('ffmpeg', ['-y', '-i', raw.path, '-vf', safeShotCropFilter(crop.screen, crop.statusBarPx), cropped], {timeout: 10_000, signal});
    fs.rmSync(raw.path, {force: true});
    if (r.code === 0 && fs.existsSync(cropped)) return await evidence(cropped, 'image/png');
    fs.rmSync(cropped, {force: true});
    return undefined;
  } catch {
    fs.rmSync(raw.path, {force: true});
    fs.rmSync(cropped, {force: true});
    return undefined;
  }
}

export type AndroidDriverOptions = {
  /** The granted package (the broker refuses every other one). */
  pkg: string;
  observeMode: 'batched' | 'legacy';
  isEmulator: boolean;
  denyRegex: RegExp;
  deepLinks: {schemes: string[]; hosts: string[]};
  signal?: AbortSignal;
  /** W11 staging lane: `false` makes `clearPackage()` refuse (never `pm clear`). Default: allowed (the caller's policy decides). */
  allowClearState?: boolean;
  /**
   * W11 staging lane: a plain build has no TestingAgent bridge. After {@link MISSING_BRIDGE_LATCH} bridge attempts in a row
   * end with "no VM service" or "extensions not registered", stop probing (each probe costs seconds per observation)
   * and stay on the uiautomator fallback for the rest of the run. Default off (local builds keep retrying).
   */
  latchMissingBridge?: boolean;
  /**
   * W11 staging lane (review of PR #85): never send an IME submit (ENTER/SEARCH), and never type into a field whose
   * label, hint or description reads like a composer (`stagingTextEntryRefusal`). Both are skipped with a reason.
   */
  stagingInputRules?: boolean;
  /**
   * D-42 item 7: the peer test account of a two-user run. Contact actions (call, message, send, chat) run only towards
   * it, a search field is filled with its username, and on staging a composer takes one synthetic `TA-` line only on a
   * screen that shows the peer alone (`peerStepDecision`). Absent: no peer gate.
   */
  peer?: PeerContext;
};

/** Bridge attempts in a row that must find no bridge before a latching driver stops probing. */
export const MISSING_BRIDGE_LATCH = 2;
const MISSING_BRIDGE = /did not announce a Dart VM service|bridge extensions are not registered/;

type AdbResult = {code: number; stdout: string; stderr: string};

/** The same tap-like step aimed at `center` (staging lane: the chosen control's exact centre). */
const atCentre = (action: ExploreStepAction, center: [number, number]): ExploreStepAction =>
  ('center' in action ? {...action, center} as ExploreStepAction : action);

export class AndroidExploreDriver implements ExploreDriver {
  readonly kind = 'android' as const;
  readonly deviceId: string;
  /** Action geometry (set by `readDisplay()`; `w10` may add `statusBarPx`). */
  screen: ScreenSize = {width: 720, height: 1280};
  /** Real status bar height for the screenshot crop (X0.2); never changes action geometry by itself. */
  statusBarPx?: number;
  bridge?: FlutterBridge;
  readonly pids = new Set<string>();
  currentPid?: string;
  readonly stats = {bridgeSnapshots: 0, platformFallbacks: 0, foregroundRecoveries: 0, appCrashes: 0};
  /** M9 observation latency + RPC accounting (A/B: batched stepSnapshot vs legacy serial calls). */
  readonly observeStats = {samples: [] as number[], rpc: 0, batched: 0, imeFromBridge: 0};
  /** Keyboard state from the latest observation (bridge-sourced when available). */
  lastIme?: {shown: boolean; frame?: Bounds};
  evidenceShooter?: EvidenceShooter;
  /** The bridge handle the last observation used (its `uiHealth()` answers for that screen). */
  private observedBridge?: FlutterBridge;
  /** Latched (staging lane): this build has no TestingAgent bridge; observation stays on uiautomator. */
  bridgeMissing = false;
  private missingBridgeStreak = 0;
  /** Actions the staging input rules skipped (kind and reason, bounded), for the run's details. */
  readonly stagingSkipped: {kind: string; reason: string}[] = [];
  stagingSkippedTotal = 0;
  /** Staging lane: boxes of the on-screen controls that are never tapped there (from the last bridge snapshot). */
  private stagingForbidden: TapBox[] = [];
  /** The same skips split into taps (unlabeled controls) and typing/IME submits, with samples, for the run's details. */
  readonly stagingSkips = {taps: 0, typing: 0, tapSamples: [] as {label: string; reason: string}[], typingSamples: [] as {label: string; reason: string}[]};
  /** Labels of the last observed screen (the peer gate checks who the screen shows). */
  private screenLabels: string[] = [];
  /** Peer gate decisions of a two-user run (counts and bounded samples), for the run's details. */
  readonly peerGate = {allowed: 0, refused: 0, rewritten: 0, messages: 0, samples: [] as {kind: string; verdict: string; label: string}[]};

  constructor(readonly broker: DeviceBroker, private readonly opts: AndroidDriverOptions) {
    this.deviceId = broker.serial;
  }

  private get signal() { return this.opts.signal; }

  // ------------------------------------------------------------------------------------------------------------
  // Device setup and diagnostics (moved from explore.ts; same commands, same timeouts).
  // ------------------------------------------------------------------------------------------------------------

  ready() { return deviceReady(this.broker); }
  gone() { return deviceGone(this.broker); }
  get transport() { return this.broker.transport; }

  async reverseList(): Promise<AdbResult> { return this.broker.adb(['reverse', '--list']); }
  async reverseAdd(portSpec: string): Promise<AdbResult> { return this.broker.adb(['reverse', '--no-rebind', portSpec, portSpec]); }
  async reverseRemove(portSpec: string): Promise<AdbResult> { return this.broker.adb(['reverse', '--remove', portSpec]); }

  async install(apk: string, forceArm: boolean): Promise<AdbResult> {
    return this.broker.adb(['install', '-r', ...(forceArm ? ['--abi', 'arm64-v8a'] : []), apk], {timeout: 180_000});
  }

  async readDisplay() {
    const display = await readDisplaySize(this.broker);
    this.screen = display.screen;
    this.statusBarPx = display.statusBarPx;
    return display;
  }

  async clearPackage(): Promise<AdbResult> {
    if (this.opts.allowClearState === false) throw Error('Clearing app data is refused on this lane');
    return this.broker.adb(['shell', 'pm', 'clear', this.opts.pkg]);
  }

  /** Apply package-scoped runtime permission groups (never global settings). */
  async applyPermissions(permissions: Record<string, string>, opts: {tolerant?: boolean} = {}) {
    for (const [group, permState] of Object.entries(permissions)) {
      for (const name of PERMISSION_GROUPS[group] ?? []) {
        const set = this.broker.setPermission('android.permission.' + name, permState === 'allow');
        if (opts.tolerant) await set.catch(() => undefined); else await set;
      }
    }
  }

  /** Device clock (`date +%s`); undefined when unreadable. `tolerant: false` lets an adb failure throw (run start). */
  async deviceEpochSec(opts: {timeout?: number; tolerant?: boolean} = {}): Promise<number | undefined> {
    const call = this.broker.adb(['shell', 'date', '+%s'], opts.timeout ? {timeout: opts.timeout} : {});
    const r = opts.tolerant === false ? await call : await call.catch(() => undefined);
    return Number(r?.stdout?.trim() ?? '0') || undefined;
  }

  async gfxFramestats(timeout?: number): Promise<{stdout: string}> {
    return this.broker.adb(['shell', 'dumpsys', 'gfxinfo', this.opts.pkg, 'framestats'], timeout ? {timeout} : {}).catch(() => ({stdout: ''}));
  }

  /** Pid-scoped app log in `-v epoch` format (Flutter + AndroidRuntime errors). */
  async epochAppLog(pid: string, timeout: number): Promise<AdbResult> {
    return this.broker.adb(['logcat', '--pid=' + pid, '-d', '-v', 'epoch', '-s', 'flutter:V', 'AndroidRuntime:E'], {timeout});
  }

  // ------------------------------------------------------------------------------------------------------------
  // App lifecycle and bridge (moved from explore.ts).
  // ------------------------------------------------------------------------------------------------------------

  async refreshPids() {
    const res = await this.broker.adb(['shell', 'pidof', this.opts.pkg], {timeout: 5000}).catch(() => undefined);
    const list = (res?.stdout ?? '').trim().split(/\s+/).filter(p => /^\d+$/.test(p));
    for (const p of list) this.pids.add(p);
    this.currentPid = list.at(-1);
    return this.currentPid;
  }

  async waitForForeground(ms = 10_000) {
    const end = Date.now() + ms;
    for (;;) {
      try { await this.broker.assertForeground(); return true; }
      catch (err: any) {
        if (!err?.policyBlocked || Date.now() >= end) return false;
        await delay(300, undefined, {signal: this.signal});
      }
    }
  }

  /**
   * Wait (bounded) until the broker's own input gate passes: the granted package is the only resumed app AND owns the
   * focused window. Device run 2026-12-03 (P0, Xiaomi 23021RAAEG): right after launch the first `input tap` was refused
   * for a moment although the app stayed in the foreground, so one of two same-seed runs typed no email and its sign-in
   * failed. This only waits; it never relaxes a check, and a caller retries through `broker.adb`, which re-checks.
   */
  async waitForInputFocus(ms = 2000) {
    const end = Date.now() + ms;
    for (;;) {
      try {
        await this.broker.assertForeground();
        await this.broker.assertFocusedWindow();
        return true;
      } catch (err: any) {
        if (!err?.policyBlocked || Date.now() >= end) return false;
        await delay(300, undefined, {signal: this.signal});
      }
    }
  }

  async ensureBridge(timeoutMs = 15_000): Promise<FlutterBridge | undefined> {
    if (this.bridgeMissing) return undefined;
    const pid = await this.refreshPids();
    if (!pid) return undefined;
    if (this.bridge) {
      // M9 batched mode: an open VM-service socket is enough; a failing stepSnapshot reconnects below.
      if (this.opts.observeMode === 'batched' && this.bridge.connected()) return this.bridge;
      try {
        await this.bridge.route();
        return this.bridge;
      } catch {
        await this.bridge.close().catch(() => undefined);
        this.bridge = undefined;
      }
    }
    const end = Date.now() + timeoutMs;
    let lastError = '';
    while (Date.now() < end) {
      const log = await this.broker.adb(['logcat', '--pid=' + pid, '-d', '-s', 'flutter:V'], {timeout: 6000}).catch(() => undefined);
      const candidate = new FlutterBridge(this.broker, this.signal);
      if (this.opts.observeMode === 'legacy') candidate.observeForegroundTtlMs = 0;
      try {
        this.bridge = await candidate.connect(log?.stdout ?? '', 8000);
        this.missingBridgeStreak = 0;
        return this.bridge;
      } catch (e: any) {
        lastError = String(e?.message ?? e);
        await candidate.close().catch(() => undefined);
        await delay(900, undefined, {signal: this.signal});
      }
    }
    this.noteMissingBridge(lastError);
    return undefined;
  }

  /** Count a bridge attempt that found no bridge; latch (when enabled) after {@link MISSING_BRIDGE_LATCH} in a row. */
  noteMissingBridge(lastError: string) {
    if (!MISSING_BRIDGE.test(lastError)) { this.missingBridgeStreak = 0; return; }
    this.missingBridgeStreak++;
    if (this.opts.latchMissingBridge && this.missingBridgeStreak >= MISSING_BRIDGE_LATCH) this.bridgeMissing = true;
  }

  async launchAndWait(forceRestart = false) {
    await this.bridge?.close().catch(() => undefined);
    this.bridge = undefined;
    if (forceRestart) {
      await this.broker.adb(['shell', 'am', 'force-stop', this.opts.pkg]).catch(() => undefined);
      await delay(400, undefined, {signal: this.signal});
    }
    await this.broker.launch({clearTask: forceRestart});
    const fg = await this.waitForForeground(16_000);
    if (!fg) throw Error('Granted app did not reach foreground after launch');
    await delay(1500, undefined, {signal: this.signal});
    await this.refreshPids();
    await this.ensureBridge(16_000);
  }

  // ------------------------------------------------------------------------------------------------------------
  // ExploreDriver.
  // ------------------------------------------------------------------------------------------------------------

  async observe(signal: AbortSignal | undefined = this.signal): Promise<DriverObservation> {
    // The forbidden boxes belong to one bridge snapshot; an observation without one (fallback path) has none.
    this.stagingForbidden = [];
    // Recover foreground if a previous action left the app (never interact with non-granted packages).
    const inFg = await this.waitForForeground(2500);
    if (!inFg) {
      this.stats.foregroundRecoveries++;
      await this.launchAndWait(true);
    }
    // M9: in batched mode the keyboard state comes from the app's own stepSnapshot (viewInsets); `dumpsys input_method`
    // (measured 4.4 s / 670 KB per call on Android 15) is only the fallback for APKs that do not report it.
    const b = await this.ensureBridge(4000);
    this.observedBridge = b;
    let prefetched: BridgeStepSnapshot | undefined;
    if (b && this.opts.observeMode === 'batched') prefetched = await b.stepSnapshot({uiHealth: true}).catch(() => undefined);
    const ime: {shown: boolean; frame?: Bounds} = imeFromSnapshot(prefetched) ?? await keyboardState(this.broker).catch(() => ({shown: false, frame: undefined}));
    if (prefetched?.ime) this.observeStats.imeFromBridge++;
    this.lastIme = ime;
    const imeFrame = ime.shown ? ime.frame : undefined;
    let route = '/unknown';
    let actions: ExploreAction[] = [];
    let rawLabels: string[] = [];
    let accessibility: DriverObservation['accessibility'];
    let routeHasExtra: boolean | undefined;

    let batchedHealth: BridgeUiHealth | undefined;
    if (b) {
      try {
        const observeStartedAt = performance.now();
        let snap: BridgeSnapshot;
        if (this.opts.observeMode === 'batched') {
          const step = prefetched ?? await b.stepSnapshot({uiHealth: true});
          snap = step;
          batchedHealth = step.uiHealth;
          this.observeStats.batched += step.via === 'batched' ? 1 : 0;
          this.observeStats.rpc += step.rpcCount;
        } else {
          snap = await b.semantics();
          this.observeStats.rpc += 1;
        }
        this.observeStats.samples.push(Math.round(performance.now() - observeStartedAt));
        this.stats.bridgeSnapshots++;
        route = normalizeRoute(snap.route);
        if (snap.routeHasExtra === true) routeHasExtra = true;
        const extracted = extractBridgeActions(snap, this.screen, this.opts.denyRegex, imeFrame);
        this.stagingForbidden = this.opts.stagingInputRules ? stagingForbiddenBoxes(snap.nodes ?? [], this.opts.denyRegex) : [];
        actions = extracted.actions;
        accessibility = {
          route,
          smallTouchTargets: extracted.smallTouchTargets,
          unlabeledButtons: extracted.unlabeledButtons,
          doubledLabels: extracted.doubledLabels,
          unlabeledInteractive: extracted.unlabeledInteractive,
          occludedByImeCount: extracted.occludedByImeCount,
        };
        rawLabels = (snap.nodes ?? []).flatMap(n => [n.label, n.hint, n.obscured ? '' : (n.value ?? '')]).filter(Boolean);
      } catch {
        await b.close().catch(() => undefined);
        this.bridge = undefined;
      }
    }
    if (!actions.length) {
      const pNodes = await readPlatformNodes(this.broker, signal, 2);
      if (pNodes.length) {
        this.stats.platformFallbacks++;
        actions = extractPlatformActions(pNodes, this.screen, this.opts.denyRegex, imeFrame);
        rawLabels = pNodes.flatMap(n => n.labels).filter(Boolean);
      }
      if (route === '/unknown' && this.currentPid) {
        const log = await this.broker.adb(['logcat', '--pid=' + this.currentPid, '-d', '-s', 'flutter:V'], {timeout: 5000}).catch(() => undefined);
        const logged = routesFromLog(log?.stdout ?? '');
        if (logged.length) route = normalizeRoute(logged.at(-1));
      }
    }

    this.screenLabels = rawLabels.slice(0, 400);
    const {stateId} = abstractStateHash(route, actions, ime.shown, this.screen.height);
    return {
      route,
      stateId,
      actions,
      labels: rawLabels,
      foreground: true,
      keyboardShown: ime.shown,
      ...(batchedHealth ? {uiHealth: summarizeUiHealth(batchedHealth), healthSnapshot: batchedHealth} : {}),
      healthProbe: Boolean(b),
      ...(accessibility ? {accessibility} : {}),
      ...(routeHasExtra ? {routeHasExtra} : {}),
      screen: this.screen,
      atMs: Date.now(),
    };
  }

  async uiHealth(): Promise<BridgeUiHealth | undefined> {
    return this.observedBridge ? this.observedBridge.uiHealth() : undefined;
  }

  /** The staging input rules' verdict for an action: a skip reason, or undefined when the action may run. */
  stagingInputRefusal(action: ExploreStepAction, target: ExploreAction | undefined, peerComposer = false): string | undefined {
    if (!this.opts.stagingInputRules) return undefined;
    if (action.kind === 'ime-submit') return 'IME submit (ENTER/SEARCH) is skipped on the staging lane';
    if (action.kind === 'double-tap') return 'A double tap is skipped on the staging lane (on a reel or a message it is a like)';
    if (action.kind === 'type') {
      // A manifest sign-in step that chose its field by position on the anchored sign-in form (`index` + `whenVisible`)
      // may type the test account's credentials into a text field without a label; nothing else may.
      if (action.authStep && target?.kind === 'textField' && (target.unlabeled || !realControlTexts([target.label, target.hint, target.identifier]).length)) return undefined;
      if (target?.unlabeled) return 'Text entry into an unlabeled field is skipped on the staging lane';
      // First night (2026-12-05): the explorer typed into the e-mail fields of the test account's own profile form. A saved
      // change would break the account's sign-in and could mail a stranger, so only the sign-in steps type into such fields.
      if (!action.authStep) {
        const cred = realControlTexts([target?.label, target?.hint, target?.identifier, action.label]).find(t => STAGING_CREDENTIAL_FIELD.test(t));
        if (cred) return `Text entry into a sign-in data field ("${cred.slice(0, 60)}") outside the sign-in steps is skipped on the staging lane`;
      }
      // D-42 item 7: the peer gate already allowed this composer (the screen shows the peer alone; the text is synthetic).
      if (peerComposer) return undefined;
      return stagingTextEntryRefusal([target?.label, target?.hint, target?.identifier, action.label]);
    }
    if (action.kind === 'tap' || action.kind === 'long-press') return stagingTapRefusal(target);
    return undefined;
  }

  /** D-42 item 7: the peer gate of a two-user run (no-op without `opts.peer`). May rewrite a text step's text. */
  applyPeerGate(action: ExploreStepAction, target: ExploreAction | undefined): {action: ExploreStepAction; refusal?: string; composer: boolean} {
    const peer = this.opts.peer;
    if (!peer || !(action.kind === 'tap' || action.kind === 'long-press' || action.kind === 'type')) return {action, composer: false};
    const d = peerStepDecision(peer, {kind: action.kind, targetTexts: [target?.label, target?.hint, target?.identifier, action.label], screenLabels: this.screenLabels});
    if (d.verdict === 'pass') return {action, composer: false};
    const note = (verdict: string) => { if (this.peerGate.samples.length < 30) this.peerGate.samples.push({kind: action.kind, verdict, label: String(target?.label ?? action.label ?? '').slice(0, 60)}); };
    note(d.verdict);
    if (d.verdict === 'refuse') { this.peerGate.refused++; return {action, refusal: d.reason, composer: false}; }
    if (action.kind !== 'type') { this.peerGate.allowed++; return {action, composer: false}; }
    if (d.verdict === 'rewrite') { this.peerGate.rewritten++; return {action: {...action, text: d.text, redactedText: d.text, isSecret: false}, composer: false}; }
    this.peerGate.messages++;
    return {action: {...action, text: d.text, redactedText: d.text, isSecret: false}, composer: true};
  }

  async act(action: ExploreStepAction, target: ExploreAction | undefined, signal: AbortSignal | undefined = this.signal, ctx?: DriverActContext): Promise<DriverActResult> {
    const startedAtMs = Date.now();
    // Staging lane: a tap goes to the exact centre of the chosen control (no human-model offset, no miss-tap), and it is
    // skipped when a control that is never tapped there would take the touch at that point (explore-staging-tap.ts).
    // A `type` step is under the same rule: it focuses its field with a tap at `center`.
    const stagingTap = this.opts.stagingInputRules && target && (action.kind === 'tap' || action.kind === 'long-press' || action.kind === 'type');
    if (stagingTap) action = atCentre(action, target.center);
    const peer = this.applyPeerGate(action, target);
    action = peer.action;
    const skip = peer.refusal ?? this.stagingInputRefusal(action, target, peer.composer)
      ?? (stagingTap ? stagingTapPointRefusal(target.center, target.box, this.stagingForbidden) : undefined);
    if (skip) {
      this.stagingSkippedTotal++;
      if (this.stagingSkipped.length < 50) this.stagingSkipped.push({kind: action.kind, reason: skip});
      const tap = action.kind === 'tap' || action.kind === 'double-tap' || action.kind === 'long-press';
      const sample = {label: String(target?.label ?? ('label' in action ? action.label : action.kind)).slice(0, 60), reason: skip};
      if (tap) { this.stagingSkips.taps++; if (this.stagingSkips.tapSamples.length < 20) this.stagingSkips.tapSamples.push(sample); }
      else { this.stagingSkips.typing++; if (this.stagingSkips.typingSamples.length < 20) this.stagingSkips.typingSamples.push(sample); }
      return {performed: false, reason: skip, elapsedMs: Date.now() - startedAtMs};
    }
    const beforeRoute = ctx?.route ?? '/unknown';
    const screen = this.screen;
    const defects: DriverDefect[] = [];
    let inputVia: 'os' | 'bridge' | undefined;
    let inputAccepted: boolean | undefined;
    let foregroundLost = false;
    const pidBefore = await this.refreshPids();
    const shoot = (label: string, meta: Parameters<EvidenceShooter>[1]) => this.evidenceShooter?.(label, meta) ?? Promise.resolve(undefined);
    // An input the gate refused did not run. If the focus settles to the granted app within the bound, run it once more
    // (through the same gate); otherwise the refusal stands and is reported as before (fail closed).
    const gated = async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (err: any) {
        if (!err?.policyBlocked || err?.deviceCommandRefused || !(await this.waitForInputFocus())) throw err;
        return fn();
      }
    };
    const input = (args: string[]) => gated(() => this.broker.adb(args));

    const safeSwipe = async (direction: 'DOWN' | 'UP') => {
      // Swipe geometry only needs the current IME band; the bridge reports it in one RPC (dumpsys is the fallback).
      const fresh = this.opts.observeMode === 'batched' && this.bridge?.connected() ? imeFromSnapshot(await this.bridge.stepSnapshot({uiHealth: false}).catch(() => undefined)) : undefined;
      const ime = fresh ?? await keyboardState(this.broker).catch(() => ({shown: false, frame: undefined}));
      const top = Math.round(screen.height * 0.25);
      const bottomLimit = ime.frame ? Math.min(screen.height * 0.76, ime.frame.top - 24) : Math.round(screen.height * 0.76);
      const bottom = Math.max(top + 80, Math.round(bottomLimit));
      const x = Math.round(screen.width / 2);
      const [y1, y2] = direction === 'UP' ? [top, bottom] : [bottom, top];
      await input(['shell', 'input', 'swipe', ...[x, y1, x, y2].map(String), '350']);
    };

    const checkKeyboardOcclusion = async (route: string) => {
      const ime = await keyboardState(this.broker).catch(() => ({shown: false, frame: undefined}));
      if (!ime.shown || !ime.frame) return ime.shown;
      await delay(450, undefined, {signal});
      const pNodes = await readPlatformNodes(this.broker, signal, 2);
      const focused = pNodes.find(n => n.focused && n.className === 'android.widget.EditText');
      const settledIme = await keyboardState(this.broker).catch(() => ime);
      if (focused && settledIme.shown && settledIme.frame && intersects(focused.box, settledIme.frame)) {
        const shot = await shoot(`occlusion-${route}`, {route, imeShown: true});
        defects.push({defectClass: 'keyboard-occlusion', severity: 'P2', route, signature: `focused-field-occluded:${route}`,
          title: `Focused text field is occluded by keyboard on ${route}`, evidenceRef: shot});
      }
      return settledIme.shown;
    };

    let kbShown: boolean | undefined;
    try {
      if (action.kind === 'tap') {
        await input(['shell', 'input', 'tap', String(action.center[0]), String(action.center[1])]);
        await delay(750, undefined, {signal});
        if (target?.kind === 'textField') kbShown = await checkKeyboardOcclusion(beforeRoute);
      } else if (action.kind === 'double-tap') {
        await input(['shell', 'input', 'tap', String(action.center[0]), String(action.center[1])]);
        await delay(120, undefined, {signal});
        await this.broker.adb(['shell', 'input', 'tap', String(action.center[0]), String(action.center[1])]).catch(() => undefined);
        await delay(800, undefined, {signal});
      } else if (action.kind === 'long-press') {
        const [cx, cy] = action.center;
        await input(['shell', 'input', 'swipe', String(cx), String(cy), String(cx), String(cy), '750']);
        await delay(800, undefined, {signal});
      } else if (action.kind === 'type') {
        await input(['shell', 'input', 'tap', String(action.center[0]), String(action.center[1])]);
        await delay(500, undefined, {signal});
        kbShown = await checkKeyboardOcclusion(beforeRoute);
        if (ADB_TEXT.test(action.text)) {
          await gated(() => this.broker.inputText(action.text));
          inputVia = 'os';
          inputAccepted = true;
        } else {
          const b = await this.ensureBridge(6000);
          if (b) {
            const entered = await b.enterText(action.text);
            inputVia = 'bridge';
            inputAccepted = entered.entered ? entered.accepted : false;
            // Record an Owner Decision Card when Nepali Devanagari digits are rejected by a field formatter.
            if (/[०-९]/.test(action.text) && entered.entered && entered.accepted === false) {
              const shot = await shoot(`nepali-digits-${beforeRoute}`, {route: beforeRoute, stateId: ctx?.stateId});
              // D-42: the field is named by role unless its label is plain app chrome; the typed text is TestingAgent's own.
              defects.push({defectClass: 'nepali-numeral-rejected', severity: 'P2', route: beforeRoute, signature: `nepali-digits-rejected:${safeLabel(action.label) ?? 'field'}`,
                title: `${describeControl(action.label, 'textField').replace(/^./, c => c.toUpperCase())} on ${beforeRoute} rejected Nepali Devanagari numerals (${action.text})`, evidenceRef: shot});
            }
          }
        }
        await delay(550, undefined, {signal});
      } else if (action.kind === 'scroll') {
        await safeSwipe(action.direction);
        await delay(650, undefined, {signal});
      } else if (action.kind === 'swipe') {
        const y = Math.round(screen.height * 0.52);
        const leftX = Math.round(screen.width * 0.16);
        const rightX = Math.round(screen.width * 0.84);
        const [x1, x2] = action.direction === 'LEFT' ? [rightX, leftX] : [leftX, rightX];
        await input(['shell', 'input', 'swipe', String(x1), String(y), String(x2), String(y), '350']);
        await delay(650, undefined, {signal});
      } else if (action.kind === 'pull-to-refresh') {
        const ptr = pullToRefreshCoords(screen);
        await input(['shell', 'input', 'swipe', String(ptr.x), String(ptr.y1), String(ptr.x), String(ptr.y2), ptr.durationMs]);
        await delay(1100, undefined, {signal});
      } else if (action.kind === 'ime-submit') {
        const keycode = action.key === 'SEARCH' ? 'KEYCODE_SEARCH' : 'KEYCODE_ENTER';
        await this.broker.adb(['shell', 'input', 'keyevent', keycode]).catch(() => undefined);
        await delay(750, undefined, {signal});
      } else if (action.kind === 'back') {
        const count = Math.min(2, Math.max(1, action.count ?? 1));
        for (let i = 0; i < count; i++) {
          await this.broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']).catch(() => undefined);
          if (i + 1 < count) await delay(180, undefined, {signal});
        }
        await delay(700, undefined, {signal});
      } else if (action.kind === 'hide-keyboard') {
        const ime = await keyboardState(this.broker).catch(() => ({shown: false}));
        if (ime.shown) {
          await this.broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']).catch(() => undefined);
          await delay(500, undefined, {signal});
        }
      } else if (action.kind === 'open-link') {
        const parsedUrl = new URL(action.url);
        const scheme = parsedUrl.protocol.slice(0, -1);
        if (this.opts.deepLinks.schemes.includes(scheme) && (!parsedUrl.hostname || this.opts.deepLinks.hosts.includes(parsedUrl.hostname))) {
          await this.broker.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', action.url, '-p', this.opts.pkg]);
          await delay(1400, undefined, {signal});
        }
      } else if (action.kind === 'relaunch') {
        // A real restart (force-stop + clear task), as `relaunch()` and the replay's `launchApp` do. Without it `am start`
        // only re-fronts the running task on the same screen, and the stall rule relaunches in a no-op loop (P3 1204).
        await this.launchAndWait(true);
      }
    } catch (err: any) {
      if (err?.policyBlocked) {
        foregroundLost = true;
      } else if (await deviceGone(this.broker)) {
        throw err;
      }
    }

    // Check whether the app crashed (PID vanished) or lost foreground.
    const pidAfter = await this.refreshPids();
    if (pidBefore && (!pidAfter || pidAfter !== pidBefore) && action.kind !== 'relaunch') {
      // No `-s` tag filter: native crashes log under `libc`/`DEBUG` (crash buffer, included in the default
      // main,system,crash buffers). Bounded by pid scope, a tail count and the timeout.
      const crashLog = await this.broker.adb(['logcat', '--pid=' + pidBefore, '-d', '-t', '2000'], {timeout: 5000}).catch(() => undefined);
      // Only call an unexplained death a defect when the device answered the log read (not an adb hiccup).
      const crash = classifyCrash({logcat: crashLog?.stdout ?? '', packageName: this.opts.pkg, pid: pidBefore, processDied: crashLog?.code === 0});
      const crashSignature = `${action.kind}-${'label' in action ? action.label : beforeRoute}`;
      if (isAppCrashKind(crash.kind)) {
        this.stats.appCrashes++;
        defects.push({defectClass: 'app-crash', severity: 'P1', route: beforeRoute, signature: `crash-after-${crashSignature}`,
          title: `App crashed after ${action.kind} on ${beforeRoute}: ${crash.reason}`});
      } else if (crash.kind === 'anr') {
        defects.push({defectClass: 'app-anr', severity: 'P1', route: beforeRoute, signature: `anr-after-${crashSignature}`,
          title: `App not responding after ${action.kind} on ${beforeRoute}: ${crash.reason}`});
      } else if (crash.kind === 'process-death-unknown') {
        defects.push({defectClass: 'app-process-death', severity: 'P2', route: beforeRoute, signature: `process-death-after-${crashSignature}`,
          title: `App process died after ${action.kind} on ${beforeRoute} with no crash or ANR in logcat`});
      }
    }

    if (!(await this.waitForForeground(1500))) {
      foregroundLost = true;
      this.stats.foregroundRecoveries++;
      let recovered = false;
      for (let attempt = 0; attempt < 2 && !recovered; attempt++) {
        try {
          await this.launchAndWait(true);
          recovered = true;
        } catch (err) {
          if (await deviceGone(this.broker)) throw err;
          if (attempt === 0) await delay(1500, undefined, {signal});
        }
      }
      if (!recovered) return {performed: true, leftApp: true, foregroundLost: true, stop: true, defects, elapsedMs: Date.now() - startedAtMs};
    }

    return {
      performed: true,
      ...(inputVia ? {inputVia} : {}),
      ...(inputAccepted !== undefined ? {inputAccepted} : {}),
      ...(kbShown !== undefined ? {keyboardShown: kbShown} : {}),
      ...(foregroundLost ? {foregroundLost: true, leftApp: true} : {}),
      defects,
      elapsedMs: Date.now() - startedAtMs,
    };
  }

  /** App-rendered pixels from the in-app companion (no OS chrome, so nothing to crop); `saveScreenshot` is the evidence path. */
  async screenshot(): Promise<DriverScreenshot> {
    const b = this.bridge;
    if (!b) return {ok: false, reason: 'bridge unavailable'};
    try {
      const shot = await b.screenshot();
      return {ok: shot.ok, png: shot.png, route: shot.route ?? null, width: shot.width, height: shot.height, reason: shot.reason};
    } catch (e: any) {
      return {ok: false, reason: String(e?.message ?? e).slice(0, 120)};
    }
  }

  async saveScreenshot(dir: string, name: string, signal: AbortSignal | undefined = this.signal): Promise<SavedScreenshot | undefined> {
    return captureSafeShot(this.broker, dir, name, this.opts.isEmulator, {screen: this.screen, statusBarPx: this.statusBarPx}, signal);
  }

  async navigate(route: string): Promise<{navigated: boolean; route: string | null; error?: string}> {
    const b = await this.ensureBridge(6000);
    if (!b) return {navigated: false, route: null, error: 'FlutterBridge unavailable'};
    const nav = await b.navigate(route, 'go');
    return {navigated: nav.navigated, route: nav.route, ...(nav.error ? {error: nav.error} : {})};
  }

  async relaunch(): Promise<void> {
    await this.launchAndWait(true);
  }

  async close(opts: {removeForward?: boolean} = {}): Promise<void> {
    await this.bridge?.close(opts);
  }
}

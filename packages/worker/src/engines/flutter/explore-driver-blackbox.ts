/**
 * W10 X0.3 / X3.4 — the black-box `ExploreDriver`: screenshots plus the platform accessibility tree, OS input only,
 * no in-app bridge (plan X0.3: "black-box adapter builds on `extractPlatformActions`"; X4.3 release parity replays
 * journeys through it on a build without the bridge).
 *
 * A black box cannot know the app's route: observations report `route: null` and the state id hashes the visible
 * controls. It has no network tap and no log ring, so its reward signals are cells, screenshots, no-change, app exits
 * and the check registry; the ledger pays the same way on every driver.
 *
 * Transport: `BlackBoxTransport` is the OS surface. `androidBlackBoxTransport` implements it over the locked
 * `DeviceBroker` (uiautomator dump, `input` tap/swipe/text/keyevent, `screencap`), so every command passes the same
 * fail-closed allowlist as the Android driver. Physical-phone screenshots need the status-bar crop of the Android
 * driver; this transport takes screenshots on TestingAgent emulators only and reports the gap on phones.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ADB_TEXT} from '../../../../contracts/src/index.ts';
import {androidCapture} from '../../android/adb.ts';
import type {DeviceBroker} from '../../android/broker.ts';
import {bounds, keyboardState, type Bounds} from '../../android/diagnostics.ts';
import type {DriverActContext, DriverActResult, DriverDefect, DriverObservation, DriverScreenshot, EvidenceShooter, ExploreDriver, HumanModel} from './explore-driver.ts';
import {readDisplaySize} from './explore-driver-android.ts';
import {abstractStateHash, extractPlatformActions, type ExploreAction, type ExploreStepAction, type PlatformNode, type ScreenSize} from './explore-graph.ts';
import {controlShort, safeLabel} from './finding-text.ts';

/** The route the black box hashes states under (it cannot see the app's router). */
export const BLACK_BOX_ROUTE = '/black-box';
/** Swipe durations the OS input path accepts (the broker allowlist: 350/650/750 ms). */
export const BLACK_BOX_SWIPE_MS = [350, 650, 750] as const;

export interface BlackBoxTransport {
  readonly deviceId: string;
  displaySize(): Promise<ScreenSize>;
  /** Accessibility nodes of the app under test only (other packages' nodes are dropped by the transport). */
  nodes(): Promise<PlatformNode[]>;
  keyboard?(): Promise<{shown: boolean; frame?: Bounds}>;
  /** A privacy-safe screenshot, or undefined when none can be taken safely. */
  screenshot(): Promise<Buffer | undefined>;
  tap(x: number, y: number): Promise<void>;
  longPress(x: number, y: number): Promise<void>;
  swipe(from: [number, number], to: [number, number], durationMs: number): Promise<void>;
  back(): Promise<void>;
  /** Type into the focused field; false when the OS input path cannot type this text. */
  typeText(text: string): Promise<boolean>;
  /** The app under test owns the foreground. */
  foreground(): Promise<boolean>;
  /** Process id of the app under test (undefined when not running). */
  processId(): Promise<string | undefined>;
  launch(): Promise<void>;
  close?(): Promise<void>;
}

export type BlackBoxDriverOptions = {
  denyRegex: RegExp;
  human?: Pick<HumanModel, 'swipePath'>;
  settleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** The allowed OS swipe duration nearest to the human model's stroke time. */
export const nearestSwipeMs = (ms: number) => BLACK_BOX_SWIPE_MS.reduce((best, d) => (Math.abs(d - ms) < Math.abs(best - ms) ? d : best), BLACK_BOX_SWIPE_MS[0]);

export class BlackBoxExploreDriver implements ExploreDriver {
  readonly kind = 'black-box' as const;
  screen: ScreenSize = {width: 720, height: 1280};
  evidenceShooter?: EvidenceShooter;
  readonly stats = {observations: 0, foregroundRecoveries: 0, appExits: 0, relaunches: 0, screenshots: 0, typedRefused: 0};
  private sized = false;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(readonly transport: BlackBoxTransport, private readonly opts: BlackBoxDriverOptions) {
    this.sleep = opts.sleep ?? realSleep;
    this.now = opts.now ?? Date.now;
  }

  get deviceId() { return this.transport.deviceId; }

  async observe(): Promise<DriverObservation> {
    if (!this.sized) { this.screen = await this.transport.displaySize(); this.sized = true; }
    let fg = await this.transport.foreground();
    if (!fg) {
      this.stats.foregroundRecoveries++;
      await this.transport.launch();
      fg = await this.transport.foreground();
    }
    this.stats.observations++;
    const ime = (await this.transport.keyboard?.().catch(() => undefined)) ?? {shown: false};
    const nodes = await this.transport.nodes();
    const actions = extractPlatformActions(nodes, this.screen, this.opts.denyRegex, ime.shown ? ime.frame : undefined);
    const {stateId} = abstractStateHash(BLACK_BOX_ROUTE, actions, ime.shown, this.screen.height);
    return {
      route: null,
      stateId,
      actions,
      labels: nodes.flatMap((n) => n.labels).filter(Boolean),
      foreground: fg,
      keyboardShown: ime.shown,
      screen: this.screen,
      atMs: this.now(),
    };
  }

  private strokeMs(from: [number, number], to: [number, number]) {
    const path = this.opts.human?.swipePath(from, to);
    return nearestSwipeMs(path ? path.reduce((a, p) => a + p[2], 0) : 350);
  }

  async act(step: ExploreStepAction, target: ExploreAction | undefined, _signal?: AbortSignal, ctx?: DriverActContext): Promise<DriverActResult> {
    const started = this.now();
    const route = ctx?.route ?? BLACK_BOX_ROUTE;
    const t = this.transport;
    const {width, height} = this.screen;
    const label = 'label' in step ? step.label : step.kind;
    const pidBefore = step.kind === 'relaunch' ? undefined : await t.processId().catch(() => undefined);
    let performed = true;
    let reason: string | undefined;
    let inputAccepted: boolean | undefined;
    const swipe = async (from: [number, number], to: [number, number]) => t.swipe(from, to, this.strokeMs(from, to));
    try {
      switch (step.kind) {
        case 'tap': await t.tap(step.center[0], step.center[1]); break;
        case 'double-tap':
          await t.tap(step.center[0], step.center[1]);
          await this.sleep(120);
          await t.tap(step.center[0], step.center[1]);
          break;
        case 'long-press': await t.longPress(step.center[0], step.center[1]); break;
        case 'type':
          await t.tap(step.center[0], step.center[1]);
          await this.sleep(400);
          inputAccepted = await t.typeText(step.text);
          if (!inputAccepted) { this.stats.typedRefused++; reason = 'the OS input path cannot type this text (no bridge)'; }
          break;
        case 'scroll':
          await (step.direction === 'DOWN' ? swipe([width / 2, height * 0.72], [width / 2, height * 0.3]) : swipe([width / 2, height * 0.3], [width / 2, height * 0.72]));
          break;
        case 'swipe':
          await (step.direction === 'LEFT' ? swipe([width * 0.84, height * 0.52], [width * 0.16, height * 0.52]) : swipe([width * 0.16, height * 0.52], [width * 0.84, height * 0.52]));
          break;
        case 'pull-to-refresh': await swipe([width / 2, height * 0.25], [width / 2, height * 0.7]); break;
        case 'back': {
          const n = Math.min(2, Math.max(1, step.count ?? 1));
          for (let i = 0; i < n; i++) await t.back();
          break;
        }
        case 'hide-keyboard': {
          const ime = await t.keyboard?.().catch(() => undefined);
          if (ime?.shown !== false) await t.back();
          break;
        }
        case 'relaunch': await this.relaunch(); break;
        default:
          performed = false;
          reason = `${step.kind} is not offered by the black-box driver`;
      }
    } catch (e: any) {
      performed = false;
      reason = String(e?.message ?? e).slice(0, 160);
    }
    if (performed && step.kind !== 'relaunch') await this.sleep(this.opts.settleMs ?? 700);
    const defects: DriverDefect[] = [];
    let leftApp = false;
    if (step.kind !== 'relaunch') {
      const pidAfter = await t.processId().catch(() => undefined);
      const fg = await t.foreground().catch(() => false);
      if ((pidBefore && pidAfter !== pidBefore) || !fg) {
        leftApp = true;
        if (pidBefore && pidAfter !== pidBefore) {
          this.stats.appExits++;
          // No log ring in a black box: the process ended, its cause is unknown (crash vs. exit is not claimed).
          // D-42: a control is named by role unless its label is plain app chrome.
          const what = 'label' in step ? `${step.kind} on ${controlShort(step.label)}` : step.kind;
          defects.push({defectClass: 'app-process-death', severity: 'P2', route, signature: `process-death-after-${step.kind}-${'label' in step ? safeLabel(step.label) ?? 'control' : label}`.slice(0, 160),
            title: `The app process ended after ${what} (black box: cause unknown)`});
        }
        try { await this.relaunch(); } catch {
          return {performed, inputVia: 'os', leftApp: true, foregroundLost: true, stop: true, defects, elapsedMs: this.now() - started};
        }
      }
    }
    return {
      performed,
      inputVia: 'os',
      ...(reason ? {reason} : {}),
      ...(inputAccepted !== undefined ? {inputAccepted} : {}),
      ...(leftApp ? {leftApp: true, foregroundLost: true} : {}),
      ...(defects.length ? {defects} : {}),
      elapsedMs: this.now() - started,
    };
  }

  async screenshot(): Promise<DriverScreenshot> {
    const png = await this.transport.screenshot().catch(() => undefined);
    if (!png) return {ok: false, reason: 'no privacy-safe screenshot on this device'};
    this.stats.screenshots++;
    return {ok: true, png, route: null, width: this.screen.width, height: this.screen.height};
  }

  async relaunch(): Promise<void> {
    this.stats.relaunches++;
    await this.transport.launch();
  }

  async close(): Promise<void> { await this.transport.close?.(); }
}

// ---------------------------------------------------------------------------------------------------------------
// Android OS surface over the locked DeviceBroker (same allowlist as the Android driver).
// ---------------------------------------------------------------------------------------------------------------

const decodeXml = (text: string) => text.replace(/&(amp|quot|apos|lt|gt);/g, (_, name) => ({amp: '&', quot: '"', apos: "'", lt: '<', gt: '>'})[name as 'amp']);

/** Parse a uiautomator dump into platform nodes of one package. */
export function parseUiautomatorNodes(xml: string, pkg: string): PlatformNode[] {
  return [...xml.matchAll(/<node\s+([^>]+)>/g)].flatMap(([, source]) => {
    const attrs = Object.fromEntries([...source.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, decodeXml(value)]));
    const box = bounds(attrs.bounds ?? '');
    return box && attrs.package === pkg ? [{box, labels: [attrs.text, attrs['content-desc'], attrs.hint].filter(Boolean), id: attrs['resource-id'], className: attrs.class, focused: attrs.focused === 'true'}] : [];
  });
}

export function androidBlackBoxTransport(broker: DeviceBroker, o: {pkg: string; isEmulator: boolean; launchWaitMs?: number}): BlackBoxTransport {
  const adb = (args: string[], timeout?: number) => broker.adb(args, timeout ? {timeout} : {});
  const transport: BlackBoxTransport = {
    deviceId: broker.serial,
    async displaySize() { return (await readDisplaySize(broker)).screen; },
    async nodes() {
      for (let i = 0; i < 3; i++) {
        const dump = await adb(['shell', '-tt', 'uiautomator', 'dump', '/dev/tty'], 12_000).catch(() => undefined);
        if (dump?.code === 0 && dump.stdout.includes('</hierarchy>')) return parseUiautomatorNodes(dump.stdout, o.pkg);
        await realSleep(500 * (i + 1));
      }
      return [];
    },
    keyboard: () => keyboardState(broker),
    async screenshot() {
      // Physical phones: the status bar can show the owner's notifications; only the Android driver's crop path may
      // persist those screens. The black box takes screenshots on TestingAgent emulators only.
      if (!o.isEmulator) return undefined;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-blackbox-'));
      try {
        const shot = await androidCapture(broker, dir, 'shot.png');
        return shot?.path ? fs.readFileSync(shot.path) : undefined;
      } finally {
        fs.rmSync(dir, {recursive: true, force: true});
      }
    },
    async tap(x, y) { await adb(['shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))]); },
    async longPress(x, y) { await adb(['shell', 'input', 'swipe', ...[x, y, x, y].map((v) => String(Math.round(v))), '750']); },
    async swipe(from, to, durationMs) { await adb(['shell', 'input', 'swipe', ...[from[0], from[1], to[0], to[1]].map((v) => String(Math.round(v))), String(nearestSwipeMs(durationMs))]); },
    async back() { await adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']); },
    async typeText(text) {
      if (!ADB_TEXT.test(text)) return false;
      await broker.inputText(text);
      return true;
    },
    async foreground() {
      try { await broker.assertForeground(); return true; } catch { return false; }
    },
    async processId() {
      const r = await adb(['shell', 'pidof', o.pkg], 5000);
      return r.stdout.trim().split(/\s+/).find((p) => /^\d{1,10}$/.test(p));
    },
    async launch() {
      await broker.launch({clearTask: true});
      const until = Date.now() + (o.launchWaitMs ?? 10_000);
      while (Date.now() < until) {
        if (await transport.foreground()) return;
        await realSleep(400);
      }
    },
  };
  return transport;
}

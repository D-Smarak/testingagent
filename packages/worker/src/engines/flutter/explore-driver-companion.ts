/**
 * W10 X0.3 / X3.4 — the companion `ExploreDriver`: the in-app TestingAgent companion (VM-service extensions
 * `stepSnapshot`, `tap`, `swipe`, `back`, `enterText`, `screenshot`, `logs`, `frames`, `navigate`) with no adb and no
 * XCUITest. It serves the iOS simulator and iPhone (C6 `IosAppSession`) and any headless host that launches the app
 * with the companion overlay.
 *
 * The driver only observes and acts; it never grades itself. Its signals for the reward ledger are independent:
 * route and semantics from the app's own snapshot, API operations (method + path shape, never headers or bodies) and
 * Flutter errors from the app's log ring, app exits from the launcher process, frames from the frame ring.
 *
 * Transport: a `CompanionTransport` starts (or restarts) the app and hands back a connected bridge. The C6 session
 * (`packages/worker/src/ios/session.ts`, `mac-lab` path) is wrapped by `iosSessionTransport` without being edited; unit
 * tests use an in-memory transport.
 */
import crypto from 'node:crypto';
import type {BridgeStepSnapshot, BridgeUiHealth, CompanionFrames, CompanionLogs, CompanionScreenshot, EnterTextResult, BridgeNavigateResult} from '../../android/flutter-bridge.ts';
import {imeFromSnapshot, summarizeUiHealth} from '../../android/flutter-bridge.ts';
import {safeText} from '../../runtime.ts';
import type {DriverActContext, DriverActResult, DriverDefect, DriverObservation, DriverScreenshot, EvidenceShooter, ExploreDriver, HumanModel} from './explore-driver.ts';
import {abstractStateHash, extractBridgeActions, normalizeRoute, type ExploreAction, type ExploreStepAction, type ScreenSize} from './explore-graph.ts';
import {controlShort, maskUserText, safeLabel} from './finding-text.ts';

/** The companion calls this driver uses (structurally a subset of `FlutterBridge`). */
export type CompanionBridgeLike = {
  stepSnapshot(opts?: {uiHealth?: boolean}): Promise<BridgeStepSnapshot>;
  tap(x: number, y: number, holdMs?: number): Promise<{ok: boolean; route?: string | null}>;
  swipe(points: [number, number, number][]): Promise<{ok: boolean; route?: string | null}>;
  back(): Promise<{ok: boolean; popped: boolean; route: string | null}>;
  enterText(text: string): Promise<EnterTextResult>;
  screenshot(scale?: number): Promise<CompanionScreenshot>;
  logs(since?: number): Promise<CompanionLogs>;
  frames(since?: number): Promise<CompanionFrames>;
  navigate?(location: string, mode?: 'go' | 'push'): Promise<BridgeNavigateResult>;
  uiHealth?(): Promise<BridgeUiHealth | undefined>;
  readonly rpcCalls?: number;
};

/** Starts the app under test with the companion and keeps track of its process. */
export interface CompanionTransport {
  /** Device or instance id (simulator UDID, iPhone UDID, headless instance). */
  readonly deviceId: string;
  /** The launched process is still running. */
  readonly alive: boolean;
  /** (Re)launch the app and connect to its companion (the previous process and connection are closed). */
  start(): Promise<CompanionBridgeLike>;
  stop(): Promise<void>;
}

/** Wrap a C6 `IosAppSession` (structural: no import from the `mac-lab` path). */
export function iosSessionTransport(session: {udid: string; readonly alive: boolean; start(): Promise<CompanionBridgeLike>; stop(): Promise<void>}): CompanionTransport {
  return {
    get deviceId() { return session.udid; },
    get alive() { return session.alive; },
    start: () => session.start(),
    stop: () => session.stop(),
  };
}

export type CompanionDriverOptions = {
  /** The project's `denyActionPattern` (destructive or outward-facing controls are never offered). */
  denyRegex: RegExp;
  /** Pointer paths for swipes (the companion replays full paths with real timestamps). Default: a straight 300 ms stroke. */
  human?: Pick<HumanModel, 'swipePath'>;
  /** Screenshot scale passed to the companion (default 0.4). */
  screenshotScale?: number;
  /** Settle time after an action before the next observation (default 600 ms). */
  settleMs?: number;
  /** How long a launch waits for the router to report a route (default 12 s). */
  launchWaitMs?: number;
  /** Waiting (tests pass a no-op or a simulated clock). */
  sleep?: (ms: number) => Promise<void>;
  /** Driver clock (ms). Default `Date.now`. */
  now?: () => number;
};

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const API_OP = /\b(GET|POST|PUT|PATCH|DELETE)\s+(?:https?:\/\/[^/\s]+)?(\/[A-Za-z0-9_\-/.]{1,120})(?:[^\s]*\s+(?:→\s*)?(\d{3})\b)?/;
/** Method + path shape only: numeric and long hex ids become `:id`; query strings never reach this point. */
export function apiPathShape(path: string): string {
  return path.replace(/\/\d+(?=\/|$)/g, '/:id').replace(/\/[0-9a-f-]{16,}(?=\/|$)/gi, '/:id');
}
const sig = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);

export class CompanionExploreDriver implements ExploreDriver {
  readonly kind = 'companion' as const;
  /** Action geometry in physical px (the companion's semantics rects), updated on every observation. */
  screen: ScreenSize = {width: 1170, height: 2532};
  evidenceShooter?: EvidenceShooter;
  bridge?: CompanionBridgeLike;
  readonly stats = {launches: 0, relaunches: 0, foregroundRecoveries: 0, appExits: 0, observations: 0, rpc: 0, logLines: 0, flutterErrors: 0, apiOps: 0, frames: 0, jankOver32ms: 0};
  private logCursor = 0;
  private frameCursor = 0;
  private lastRoute = '/unknown';
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(readonly transport: CompanionTransport, private readonly opts: CompanionDriverOptions) {
    this.sleep = opts.sleep ?? realSleep;
    this.now = opts.now ?? Date.now;
  }

  get deviceId() { return this.transport.deviceId; }

  /** Launch the app and wait until the router reports a route (splash finished) or `launchWaitMs` passes. */
  async start(): Promise<void> {
    this.bridge = await this.transport.start();
    this.stats.launches++;
    this.logCursor = 0;
    this.frameCursor = 0;
    const until = this.now() + (this.opts.launchWaitMs ?? 12_000);
    while (this.now() < until) {
      const snap = await this.bridge.stepSnapshot().catch(() => undefined);
      if (snap?.route) break;
      await this.sleep(400);
    }
  }

  private async ensure(): Promise<CompanionBridgeLike> {
    if (!this.bridge || !this.transport.alive) {
      if (this.bridge) this.stats.foregroundRecoveries++;
      await this.start();
    }
    return this.bridge!;
  }

  async observe(): Promise<DriverObservation> {
    let b = await this.ensure();
    let snap: BridgeStepSnapshot;
    try {
      snap = await b.stepSnapshot({uiHealth: true});
    } catch (e) {
      if (this.transport.alive) throw e;
      this.stats.foregroundRecoveries++;
      await this.start();
      b = this.bridge!;
      snap = await b.stepSnapshot({uiHealth: true});
    }
    this.stats.observations++;
    this.stats.rpc += snap.rpcCount ?? 1;
    // Semantics rects are physical px; `viewport` is logical. The shared extractor works in physical px (as on Android).
    const dpr = snap.devicePixelRatio > 0 ? snap.devicePixelRatio : 1;
    const width = Math.round(snap.ime?.physicalWidth || snap.viewport.width * dpr) || this.screen.width;
    const height = Math.round(snap.ime?.physicalHeight || snap.viewport.height * dpr) || this.screen.height;
    this.screen = {width, height};
    const ime = imeFromSnapshot(snap) ?? {shown: false};
    const extracted = extractBridgeActions(snap, this.screen, this.opts.denyRegex, ime.shown ? ime.frame : undefined);
    const route = snap.route ? normalizeRoute(snap.route) : null;
    this.lastRoute = route ?? '/unknown';
    const {stateId} = abstractStateHash(this.lastRoute, extracted.actions, ime.shown, this.screen.height);
    const health = snap.uiHealth;
    return {
      route,
      stateId,
      actions: extracted.actions,
      labels: (snap.nodes ?? []).flatMap((n) => [n.label, n.hint, n.obscured ? '' : (n.value ?? '')]).filter(Boolean),
      foreground: this.transport.alive && snap.lifecycleResumed !== false,
      keyboardShown: ime.shown,
      ...(health ? {uiHealth: summarizeUiHealth(health), healthSnapshot: health} : {}),
      healthProbe: true,
      accessibility: {route: this.lastRoute, smallTouchTargets: extracted.smallTouchTargets, unlabeledButtons: extracted.unlabeledButtons,
        doubledLabels: extracted.doubledLabels, unlabeledInteractive: extracted.unlabeledInteractive, occludedByImeCount: extracted.occludedByImeCount},
      ...(snap.routeHasExtra ? {routeHasExtra: true} : {}),
      screen: this.screen,
      atMs: this.now(),
    };
  }

  async uiHealth(): Promise<BridgeUiHealth | undefined> {
    return this.bridge?.uiHealth ? this.bridge.uiHealth() : undefined;
  }

  private path(from: [number, number], to: [number, number]): [number, number, number][] {
    return this.opts.human ? this.opts.human.swipePath(from, to) : [[from[0], from[1], 0], [to[0], to[1], 300]];
  }

  async act(step: ExploreStepAction, target: ExploreAction | undefined, _signal?: AbortSignal, ctx?: DriverActContext): Promise<DriverActResult> {
    const started = this.now();
    const route = ctx?.route ?? this.lastRoute;
    const defects: DriverDefect[] = [];
    const label = 'label' in step ? step.label : step.kind;
    let inputAccepted: boolean | undefined;
    let keyboardShown: boolean | undefined;
    let performed = true;
    let reason: string | undefined;
    let leftApp = false;
    const {width, height} = this.screen;
    try {
      const b = await this.ensure();
      switch (step.kind) {
        case 'tap': await b.tap(step.center[0], step.center[1], 70); break;
        case 'long-press': await b.tap(step.center[0], step.center[1], 650); break;
        case 'double-tap':
          await b.tap(step.center[0], step.center[1], 60);
          await this.sleep(120);
          await b.tap(step.center[0], step.center[1], 60);
          break;
        case 'type': {
          await b.tap(step.center[0], step.center[1], 70);
          await this.sleep(250);
          const r = await b.enterText(step.text);
          inputAccepted = r.entered ? r.accepted !== false : false;
          keyboardShown = true;
          break;
        }
        case 'scroll': {
          const cx = width / 2;
          const [from, to]: [number, number][] = step.direction === 'DOWN' ? [[cx, height * 0.72], [cx, height * 0.3]] : [[cx, height * 0.3], [cx, height * 0.72]];
          await b.swipe(this.path(from, to));
          break;
        }
        case 'swipe': {
          const cy = height / 2;
          const [from, to]: [number, number][] = step.direction === 'LEFT' ? [[width * 0.85, cy], [width * 0.15, cy]] : [[width * 0.15, cy], [width * 0.85, cy]];
          await b.swipe(this.path(from, to));
          break;
        }
        case 'pull-to-refresh':
          await b.swipe(this.path([width / 2, height * 0.25], [width / 2, height * 0.7]));
          break;
        case 'back': {
          const n = Math.min(2, Math.max(1, step.count ?? 1));
          for (let i = 0; i < n; i++) await b.back();
          break;
        }
        case 'hide-keyboard':
          // The bridge's `back` pops the route (it would leave /sign-in mid-bootstrap), and there is no unfocus
          // extension. Bridge taps reach Flutter under the keyboard, so leaving it up is safe: reported, not faked.
          performed = false;
          reason = 'the companion has no keyboard dismiss (bridge back pops the route); the keyboard stays up';
          break;
        case 'relaunch': await this.relaunch(); break;
        default:
          // open-link and ime-submit have no companion extension yet: reported, never faked.
          performed = false;
          reason = `${step.kind} is not offered by the companion driver`;
      }
    } catch (e: any) {
      if (this.transport.alive) { performed = false; reason = String(e?.message ?? e).slice(0, 160); }
    }
    if (performed && step.kind !== 'relaunch') await this.sleep(this.opts.settleMs ?? 600);
    if (!this.transport.alive && step.kind !== 'relaunch') {
      leftApp = true;
      this.stats.appExits++;
      // D-42: a control is named by role unless its label is plain app chrome.
      const what = 'label' in step ? `${step.kind} on ${controlShort(step.label)}` : step.kind;
      defects.push({defectClass: 'app-exit', severity: 'P1', route, signature: `exit-after-${step.kind}-${'label' in step ? safeLabel(step.label) ?? 'control' : label}`.slice(0, 160),
        title: `The app process ended after ${what} on ${route}`});
      let recovered = false;
      for (let attempt = 0; attempt < 2 && !recovered; attempt++) {
        try { await this.relaunch(); recovered = true; } catch { await this.sleep(1500); }
      }
      if (!recovered) return {performed, inputVia: 'bridge', leftApp: true, foregroundLost: true, stop: true, defects, elapsedMs: this.now() - started};
    }
    const apiOps = leftApp ? [] : await this.drain(route, defects);
    return {
      performed,
      inputVia: 'bridge',
      ...(reason ? {reason} : {}),
      ...(apiOps.length ? {apiOps} : {}),
      ...(leftApp ? {leftApp: true, foregroundLost: true} : {}),
      ...(inputAccepted !== undefined ? {inputAccepted} : {}),
      ...(keyboardShown !== undefined ? {keyboardShown} : {}),
      ...(defects.length ? {defects} : {}),
      elapsedMs: this.now() - started,
    };
  }

  /** New log lines and frames since the last action: Flutter errors become defects, API lines become op shapes. */
  private async drain(route: string, defects: DriverDefect[]): Promise<NonNullable<DriverActResult['apiOps']>> {
    const b = this.bridge;
    const ops: NonNullable<DriverActResult['apiOps']> = [];
    if (!b) return ops;
    try {
      const logs = await b.logs(this.logCursor);
      this.logCursor = logs.next;
      for (const line of logs.lines) {
        this.stats.logLines++;
        if (line.text.startsWith('TA_FLUTTER_ERROR')) {
          const text = safeText(line.text.slice(17)).slice(0, 200);
          this.stats.flutterErrors++;
          defects.push({defectClass: 'flutter-error', severity: 'P2', route, signature: `flutter-error:${normalizeRoute(route)}:${sig(text.slice(0, 80))}`, title: `Flutter error on ${route}: ${maskUserText(text)}`});
          continue;
        }
        const op = API_OP.exec(line.text);
        if (op) {
          ops.push({method: op[1], pathShape: apiPathShape(op[2]), status: op[3] ? Number(op[3]) : 0, ms: 0});
          this.stats.apiOps++;
        }
      }
    } catch { /* the log ring is best effort */ }
    try {
      const fr = await b.frames(this.frameCursor);
      this.frameCursor = fr.next;
      for (const f of fr.frames) { this.stats.frames++; if (f.totalUs > 32_000) this.stats.jankOver32ms++; }
    } catch { /* the frame ring is best effort */ }
    return ops;
  }

  async screenshot(): Promise<DriverScreenshot> {
    const b = this.bridge;
    if (!b) return {ok: false, reason: 'companion not started'};
    try {
      const shot = await b.screenshot(this.opts.screenshotScale ?? 0.4);
      return {ok: shot.ok, ...(shot.png ? {png: shot.png} : {}), route: shot.route ?? null, width: shot.width, height: shot.height, ...(shot.reason ? {reason: shot.reason} : {})};
    } catch (e: any) {
      return {ok: false, reason: String(e?.message ?? e).slice(0, 120)};
    }
  }

  async navigate(route: string): Promise<{navigated: boolean; route: string | null; error?: string}> {
    const b = await this.ensure();
    if (!b.navigate) return {navigated: false, route: null, error: 'navigate not offered by this companion'};
    const nav = await b.navigate(route, 'go');
    return {navigated: nav.navigated, route: nav.route, ...(nav.error ? {error: nav.error} : {})};
  }

  async relaunch(): Promise<void> {
    this.stats.relaunches++;
    await this.start();
  }

  async close(): Promise<void> {
    await this.transport.stop();
    this.bridge = undefined;
  }
}

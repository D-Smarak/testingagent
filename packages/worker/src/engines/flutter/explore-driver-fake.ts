/**
 * W10 X0.3 — a scripted, in-memory `ExploreDriver` for unit tests of the core loop (no device, no adb, no bridge).
 * A `FakeApp` is a handful of screens with controls; tapping a control with `to` navigates, Back pops, `relaunch`
 * returns to the start screen. Screens are rendered as bridge semantics snapshots and go through the real
 * `extractBridgeActions`, so actions, control keys and state ids are the ones the Android path would produce.
 */
import {mulberry32} from '../../../../contracts/src/experiment-stats.ts';
import type {BridgeNode, BridgeUiHealth} from '../../android/flutter-bridge.ts';
import type {DriverActContext, DriverActResult, DriverObservation, DriverScreenshot, EvidenceShooter, ExploreDriver} from './explore-driver.ts';
import {abstractStateHash, extractBridgeActions, normalizeRoute, type ExploreAction, type ExploreStepAction, type ScreenSize} from './explore-graph.ts';

export type FakeControl = {
  label: string;
  kind?: 'button' | 'textField';
  /** Optional bounds in logical pixels, for fixtures with adjacent controls or bottom tabs. */
  rect?: BridgeNode['rect'];
  /** Route this control navigates to (pushed onto the back stack). */
  to?: string;
  /** Tapping this control "crashes" the app: it leaves the foreground and the driver reports an app-crash defect. */
  crash?: boolean;
  /** Flaky crash (X4.2 tests): each tap crashes with this probability, drawn from the driver's seeded PRNG (`opts.seed`). */
  crashP?: number;
};
export type FakeScreen = {
  controls: FakeControl[]; text?: string[]; errorScreen?: boolean; routeHasExtra?: boolean;
  /** W10 X6.4 planted realism-only defect: after an in-app pause and resume, typed fields on this screen are reset. */
  clearOnResume?: boolean;
};
export type FakeApp = {start: string; screens: Record<string, FakeScreen>};

const DPR = 2;

export class FakeExploreDriver implements ExploreDriver {
  readonly kind = 'fake' as const;
  readonly screen: ScreenSize = {width: 800, height: 1600};
  evidenceShooter?: EvidenceShooter;
  /** Back stack; the last entry is on screen. */
  stack: string[];
  /** Simulated clock (ms): each action costs 400 ms. */
  clock = 0;
  readonly acted: {kind: string; label?: string; route: string; center?: [number, number]}[] = [];
  readonly typed = new Map<string, string>();
  observations = 0;
  closed = false;

  private readonly rng: () => number;

  /** W10 X6.4: in-app lifecycle signal (present only with `opts.lifecycle`). */
  lifecycle?: (event: 'pause' | 'resume' | 'inactive' | 'detach', signal?: AbortSignal) => Promise<boolean>;
  /** Lifecycle signals received, in order. */
  readonly lifecycleEvents: string[] = [];
  private paused = false;

  constructor(readonly app: FakeApp, readonly deviceId = 'fake-1', private readonly opts: {screenshots?: boolean; denyRegex?: RegExp; lifecycle?: boolean; seed?: number} = {}) {
    this.stack = [app.start];
    this.rng = mulberry32(opts.seed ?? 1);
    if (opts.lifecycle) {
      this.lifecycle = async (event) => {
        this.lifecycleEvents.push(event);
        if (event === 'detach') return false;
        if (event === 'pause') this.paused = true;
        if (event === 'resume') {
          if (this.paused && this.app.screens[this.route]?.clearOnResume) {
            for (const k of [...this.typed.keys()]) if (k.startsWith(`${this.route}|`)) this.typed.delete(k);
          }
          this.paused = false;
        }
        return true;
      };
    }
  }

  /** Simulated waiting (realism case holds and settles): advances the clock only. */
  async idle(ms: number): Promise<void> { this.clock += Math.max(0, ms); }

  get route() { return this.stack.at(-1) ?? this.app.start; }

  private nodes(route: string): BridgeNode[] {
    const screen = this.app.screens[route];
    const controls = screen?.controls ?? [];
    const text = (screen?.text ?? []).map((label, i): BridgeNode => ({id: 1000 + i, label, hint: '', identifier: '', rect: [20, 40 + i * 30, 380, 64 + i * 30],
      textField: false, focused: false, button: false, enabled: true, obscured: false, tap: false}));
    return [...text, ...controls.map((c, i): BridgeNode => ({
      id: i + 1, label: c.kind === 'textField' ? '' : c.label, hint: c.kind === 'textField' ? c.label : '', identifier: '',
      value: c.kind === 'textField' ? this.typed.get(`${route}|${c.label}`) ?? '' : undefined,
      rect: c.rect ?? [20, 160 + i * 90, 380, 224 + i * 90], textField: c.kind === 'textField', focused: false, button: c.kind !== 'textField',
      enabled: true, obscured: false, tap: c.kind !== 'textField',
    }))];
  }

  private control(route: string, target: ExploreAction | undefined, center?: [number, number]): FakeControl | undefined {
    const controls = this.app.screens[route]?.controls ?? [];
    const byLabel = target ? controls.find(c => c.label === target.label || c.label === target.hint) : undefined;
    if (byLabel) return byLabel;
    if (!center) return undefined;
    const [x, y] = center.map(value => value / DPR);
    const byBounds = controls.find(({rect}) => rect && x >= rect[0] && x < rect[2] && y >= rect[1] && y < rect[3]);
    if (byBounds) return byBounds;
    const index = Math.floor((center[1] / DPR - 160) / 90);
    const control = controls[index];
    return control?.rect ? undefined : control;
  }

  private health(route: string): BridgeUiHealth {
    const s = this.app.screens[route];
    return {route, devicePixelRatio: DPR, viewport: {width: 400, height: 800}, nodesVisited: 10,
      activeSpinners: {count: 0, samples: []}, clippedTexts: {count: 0, samples: []}, brokenImages: {count: 0, samples: []},
      rawErrorTexts: {count: 0, samples: []}, displayOverrides: {textScale: null, brightness: null},
      errorScreen: Boolean(s?.errorScreen), errorWidgets: {count: s?.errorScreen ? 1 : 0, samples: []}};
  }

  async observe(): Promise<DriverObservation> {
    this.observations++;
    const route = this.route;
    const snapshot = {route, devicePixelRatio: DPR, nodes: this.nodes(route)};
    const extracted = extractBridgeActions(snapshot, this.screen, this.opts.denyRegex ?? /delete|logout/i);
    const {stateId} = abstractStateHash(route, extracted.actions, false, this.screen.height);
    const health = this.health(route);
    return {
      route: normalizeRoute(route),
      stateId,
      actions: extracted.actions,
      labels: snapshot.nodes.flatMap(n => [n.label, n.hint, n.value ?? '']).filter(Boolean),
      foreground: true,
      keyboardShown: false,
      uiHealth: {errorScreen: health.errorScreen, spinners: 0, clippedText: 0, brokenImages: 0, rawErrorText: []},
      healthSnapshot: health,
      healthProbe: true,
      accessibility: {route: normalizeRoute(route), smallTouchTargets: extracted.smallTouchTargets, unlabeledButtons: extracted.unlabeledButtons,
        doubledLabels: extracted.doubledLabels, unlabeledInteractive: extracted.unlabeledInteractive, occludedByImeCount: extracted.occludedByImeCount},
      ...(this.app.screens[route]?.routeHasExtra ? {routeHasExtra: true} : {}),
      screen: this.screen,
      atMs: this.clock,
    };
  }

  async uiHealth() { return this.health(this.route); }

  async act(step: ExploreStepAction, target: ExploreAction | undefined, _signal?: AbortSignal, ctx?: DriverActContext): Promise<DriverActResult> {
    const route = this.route;
    this.clock += 400;
    this.acted.push({kind: step.kind, label: 'label' in step ? step.label : undefined, route, ...('center' in step ? {center: step.center} : {})});
    if (step.kind === 'tap' || step.kind === 'double-tap' || step.kind === 'long-press') {
      const c = this.control(route, target, step.center);
      if (c?.crash || (c?.crashP !== undefined && this.rng() < c.crashP)) {
        this.stack = [this.app.start];
        return {performed: true, inputVia: 'sim', leftApp: true, foregroundLost: true, elapsedMs: 400,
          defects: [{defectClass: 'app-crash', severity: 'P1', route: ctx?.route ?? route, signature: `crash-after-${step.kind}-${step.label}`, title: `App crashed after ${step.kind} on ${route}`}]};
      }
      if (c?.to && this.app.screens[c.to]) this.stack.push(c.to);
    } else if (step.kind === 'type') {
      const c = this.control(route, target, step.center);
      if (c) this.typed.set(`${route}|${c.label}`, step.text);
      return {performed: true, inputVia: 'sim', inputAccepted: Boolean(c), keyboardShown: true, elapsedMs: 400};
    } else if (step.kind === 'back') {
      for (let i = 0; i < Math.min(2, Math.max(1, step.count ?? 1)); i++) if (this.stack.length > 1) this.stack.pop();
    } else if (step.kind === 'relaunch') {
      this.stack = [this.app.start];
    } else if (step.kind === 'open-link') {
      const target = new URL(step.url).pathname;
      if (this.app.screens[target]) this.stack.push(target);
    }
    return {performed: true, inputVia: 'sim', elapsedMs: 400};
  }

  async screenshot(): Promise<DriverScreenshot> {
    if (!this.opts.screenshots) return {ok: false, reason: 'screenshots disabled'};
    // Not a real PNG: the loop only hashes and stores it.
    return {ok: true, png: Buffer.from(`fake-png:${this.route}:${this.clock}`), route: this.route, width: 400, height: 800};
  }

  async navigate(route: string) {
    if (!this.app.screens[route]) return {navigated: false, route: this.route, error: 'unknown route'};
    this.stack.push(route);
    return {navigated: true, route};
  }

  async relaunch() { this.stack = [this.app.start]; }

  async close() { this.closed = true; }
}

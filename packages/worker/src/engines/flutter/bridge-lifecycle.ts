/**
 * W10 X6.3 — host client for the bridge's in-app lifecycle signal (`ext.testingagent.lifecycle`).
 *
 * The extension calls `WidgetsBinding.instance.handleAppLifecycleStateChanged` through the engine's own transition
 * order, so a realism case can background and resume the app on a physical phone without a real Home press
 * (OD-12 safe default). It is a separate module so `android/flutter-bridge.ts` stays untouched while other W10
 * tracks edit it; `lifecycleTransportFor` reaches the bridge's private `extension()` call, which keeps the
 * foreground gate (every mutating extension re-verifies that the granted app is the resumed one).
 *
 * Limits, honestly: the signal reproduces Flutter-level effects (observers, `AppLifecycleListener`, frame
 * scheduling), not native ones (activity stop, surface loss, process death). Emulator cases measure that gap.
 */
import type {FlutterBridge} from '../../android/flutter-bridge.ts';
import type {ExploreDriver} from './explore-driver.ts';

export const LIFECYCLE_EXTENSION = 'ext.testingagent.lifecycle';
export type BridgeLifecycleEvent = 'pause' | 'resume' | 'inactive';
export type BridgeLifecycleResult = {ok: boolean; state: string | null; transitions: string[]; route: string | null; reason?: string};

/** What the client needs from a bridge connection. */
export type LifecycleTransport = {
  hasExtension(name: string): boolean;
  call(params: Record<string, string>): Promise<unknown>;
};

const STATES = new Set(['resumed', 'inactive', 'hidden', 'paused', 'detached']);

/** Normalise the extension's JSON (defensive: the app is a target, not a trusted peer). */
export function parseLifecycleResult(raw: unknown): BridgeLifecycleResult {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const state = typeof r.state === 'string' && STATES.has(r.state) ? r.state : null;
  const transitions = Array.isArray(r.transitions) ? r.transitions.filter((t): t is string => typeof t === 'string' && STATES.has(t)).slice(0, 8) : [];
  return {
    ok: r.ok === true,
    state,
    transitions,
    route: typeof r.route === 'string' ? r.route.slice(0, 240) : null,
    ...(typeof r.reason === 'string' ? {reason: r.reason.slice(0, 200)} : {}),
  };
}

const EXPECTED: Record<BridgeLifecycleEvent, string> = {pause: 'paused', resume: 'resumed', inactive: 'inactive'};

export class BridgeLifecycle {
  constructor(private readonly transport: LifecycleTransport) {}

  /** True when the installed build carries the extension (older builds do not). */
  get available(): boolean { return this.transport.hasExtension('lifecycle'); }

  /** Send one in-app lifecycle signal. `detach` is refused: it is not reversible in-app. */
  async signal(event: BridgeLifecycleEvent | 'detach'): Promise<BridgeLifecycleResult> {
    if (event === 'detach') return {ok: false, state: null, transitions: [], route: null, reason: 'detach is not sent in-app'};
    if (!EXPECTED[event]) return {ok: false, state: null, transitions: [], route: null, reason: 'unknown event'};
    if (!this.available) return {ok: false, state: null, transitions: [], route: null, reason: 'build has no lifecycle extension'};
    const res = parseLifecycleResult(await this.transport.call({state: event}));
    // The engine must end in the requested state; anything else is reported as not done.
    if (res.ok && res.state !== EXPECTED[event]) return {...res, ok: false, reason: `ended in ${res.state ?? 'unknown'}`};
    return res;
  }

  /** An `ExploreDriver.lifecycle` implementation backed by this client. */
  driverHook(): NonNullable<ExploreDriver['lifecycle']> {
    return async (event) => (event === 'detach' ? false : (await this.signal(event)).ok);
  }
}

/** Adapter from a connected `FlutterBridge` (uses its foreground-gated private `extension()` call). */
export function lifecycleTransportFor(bridge: FlutterBridge): LifecycleTransport {
  const inner = bridge as unknown as {extension(name: string, params?: Record<string, string>): Promise<unknown>};
  return {
    hasExtension: (name) => bridge.hasExtension(name),
    call: (params) => inner.extension('lifecycle', params),
  };
}

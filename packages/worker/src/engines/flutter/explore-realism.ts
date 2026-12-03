/**
 * W10 X6.4 — the realism scheduler: realism catalogue cases (`realism/`) fired from inside the explore loop.
 *
 * Until now the 28-case catalogue ran only from its own runner (packet P5's direct harness), so "found with the case
 * on and missed with it off" (bar H2) could only be measured on one side. The scheduler lets the core loop
 * (`explore-core.ts`) inject cases between exploration steps, behind the explorer config flag `explorer.realism`:
 *
 *   realism: {cases: 'off' | 'all' | ['RC01', …], rate: 0..1, seed?, maxFirings?}
 *
 * - **Profiles.** `m9-baseline` (the frozen arm) never runs realism, whatever the config says (X0.1: map, learning
 *   and realism off). `w10` runs it only when the config opts in: the default is `off`, like the ranking levels
 *   (`W10_DEFAULT_LEVELS`), because a mechanism is on by default only after its bar is measured (plan §7 rules 3
 *   and 5) and bar H3 ("no finding caused by a realism case on 5 clean runs") is not measured yet. Packet P5 turns it
 *   on per arm.
 * - **Determinism.** One seeded stream (`seed`, default the run seed) is drawn exactly twice per loop decision, fired
 *   or not, so the same seed and the same trace give the same case schedule. A case fires at most once per route
 *   (case × route), and never more than `maxFirings` times per run.
 * - **Safety.** The catalogue's own gate decides (`realismCasesFor`, `realismRefusal`, `compileSteps`; locked files,
 *   not edited): synthetic lanes only; class C refused on physical devices; abstract background / interrupt steps
 *   compile to the in-app lifecycle signal unless the device is an emulator or simulator that hands the case an
 *   `OsControl` (OD-12: never a real Home or app-switch on a physical phone). The runner re-checks the gate before
 *   every case. Without an explicit device context (lane, physical) the scheduler does not start: fail-closed. The
 *   only implicit context is the `ta-gym` simulator (lane `gym`, not physical).
 * - **Recording.** Each firing is kept in the run's realism log (`firings`) and sent as a live step event. Its
 *   independent outcomes go to the reward ledger through the existing seam: a broken invariant is a
 *   `candidate-finding-e0` from source `check` (and a `realism` step assertion, signature `realism/RCnn@<route>`), and
 *   API operations the case caused are `new-api-op-run` from the network tap. A firing by itself pays nothing:
 *   paying for injected situations would teach the explorer to inject them.
 */
import {deriveSeed, mulberry32} from '../../../../contracts/src/experiment-stats.ts';
import type {ExplorerProfile, FlutterExplorerConfig} from '../../../../contracts/src/index.ts';
import type {DriverObservation, ExploreDriver} from './explore-driver.ts';
import {REALISM_CASES, realismCasesFor, runRealismCase, type RealismCase, type RealismDevice, type RealismEnv, type RealismRefusal, type RealismRunResult, type RealismRunStatus} from './realism/index.ts';

/** `w10` default when the target config says nothing: off (see the header). */
export const W10_REALISM_DEFAULT = Object.freeze({cases: 'off' as const, rate: 0.15, maxFirings: 12});

export type RealismLoopConfig = {
  /** Selected catalogue ids, in catalogue order. */
  caseIds: string[];
  /** Ids in the config that are not in the catalogue (ignored, reported). */
  unknown: string[];
  /** Chance per loop decision that an applicable case fires. */
  rate: number;
  seed: number;
  maxFirings: number;
};

type RealismConfigInput = FlutterExplorerConfig['realism'];

/** The realism configuration a run uses, or `undefined` when realism is off for it. */
export function resolveRealismConfig(profile: ExplorerProfile, config: RealismConfigInput | undefined, runSeed: number): RealismLoopConfig | undefined {
  if (profile === 'm9-baseline') return undefined;
  const r = config ?? W10_REALISM_DEFAULT;
  if (r.cases === 'off') return undefined;
  const wanted = r.cases === 'all' ? REALISM_CASES.map((c) => c.id) : [...new Set(r.cases)];
  const caseIds = REALISM_CASES.map((c) => c.id).filter((id) => wanted.includes(id));
  const unknown = wanted.filter((id) => !caseIds.includes(id)).sort();
  const rate = Math.min(1, Math.max(0, r.rate ?? W10_REALISM_DEFAULT.rate));
  if (!caseIds.length || rate <= 0) return undefined;
  return {caseIds, unknown, rate, seed: r.seed ?? runSeed, maxFirings: r.maxFirings ?? W10_REALISM_DEFAULT.maxFirings};
}

export type RealismFiring = {
  /** Trace length when the case fired (the case ran between step `step` and `step + 1`). */
  step: number;
  /** Loop decision index (0-based) at which the schedule drew this case. */
  decision: number;
  caseId: string;
  route: string;
  status: RealismRunStatus;
  /** Invariant details (counts and reasons, never typed values). */
  details: string[];
  /** Compiled steps the case executed. */
  steps: number;
  /** Driver calls by kind (`lifecycle`, `act`, `os`, …). */
  calls: Record<string, number>;
};

export type RealismLoopSummary = {
  enabled: boolean;
  reason?: string;
  config?: RealismLoopConfig;
  device?: RealismDevice;
  lifecycleMode?: 'in-app-signal' | 'os-press';
  allowed: string[];
  refused: RealismRefusal[];
  firings: RealismFiring[];
  /** Firings per status. */
  byStatus: Partial<Record<RealismRunStatus, number>>;
};

/** Device context of a run: required for every driver but the simulated gym (fail-closed). */
export function realismDeviceFor(driver: Pick<ExploreDriver, 'kind'>, given?: RealismDevice): RealismDevice | undefined {
  if (given) return given;
  if (driver.kind === 'gym') return {physical: false, platform: 'gym', lane: 'gym'};
  return undefined;
}

/** An `ExploreDriver` view with an in-app lifecycle hook added (Android: the bridge's `ext.testingagent.lifecycle`). */
export function withLifecycle(driver: ExploreDriver, hook: NonNullable<ExploreDriver['lifecycle']> | undefined): ExploreDriver {
  if (!hook || typeof driver.lifecycle === 'function') return driver;
  return new Proxy(driver, {
    get(target, prop) {
      if (prop === 'lifecycle') return hook;
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/** Waiting inside a case: the gym's simulated clock when there is one, else the caller's sleep or a real timer. */
export function realismSleepFor(driver: ExploreDriver, given?: RealismEnv['sleep']): RealismEnv['sleep'] | undefined {
  if (given) return given;
  const idle = (driver as {idle?: (ms: number) => Promise<void>}).idle;
  return typeof idle === 'function' ? (ms: number) => idle.call(driver, ms) : undefined;
}

export class RealismScheduler {
  readonly allowed: readonly RealismCase[];
  readonly refused: readonly RealismRefusal[];
  readonly lifecycleMode: 'in-app-signal' | 'os-press';
  readonly firings: RealismFiring[] = [];
  private readonly rng: () => number;
  private readonly done = new Set<string>();
  private decisions = 0;

  constructor(readonly config: RealismLoopConfig, readonly device: RealismDevice, opts: {osControl?: boolean} = {}) {
    const chosen = REALISM_CASES.filter((c) => config.caseIds.includes(c.id));
    const sel = realismCasesFor(device, {osControl: Boolean(opts.osControl) && !device.physical, cases: chosen});
    this.allowed = sel.allowed;
    this.refused = sel.refused;
    this.lifecycleMode = sel.lifecycleMode;
    this.rng = mulberry32(deriveSeed(config.seed, 'realism-schedule'));
  }

  /**
   * One loop decision: draw from the schedule and return the case to fire on this screen, if any. Exactly two draws
   * per call, fired or not, so the schedule is a function of (seed, decision index).
   */
  pick(obs: DriverObservation, route: string, inputs?: RealismEnv['inputs']): {case: RealismCase; decision: number} | undefined {
    const decision = this.decisions++;
    const u = this.rng(), v = this.rng();
    if (this.firings.length >= this.config.maxFirings || u >= this.config.rate) return undefined;
    const candidates = this.allowed.filter((c) => !this.done.has(`${c.id}|${route}`) && applies(c, obs, inputs));
    if (!candidates.length) return undefined;
    return {case: candidates[Math.min(candidates.length - 1, Math.floor(v * candidates.length))], decision};
  }

  /** Run a picked case (the runner re-checks the gate) and log it. */
  async fire(picked: {case: RealismCase; decision: number}, env: RealismEnv, step: number, route: string): Promise<RealismRunResult> {
    const c = picked.case;
    this.done.add(`${c.id}|${route}`);
    let r: RealismRunResult;
    try {
      r = await runRealismCase(c, env);
    } catch (e) {
      // An abort ends the run; any other driver failure is logged as this case's error and exploration goes on.
      if (env.signal?.aborted) throw e;
      r = {id: c.id, status: 'error', details: [`case failed to run: ${(e as Error)?.message ?? String(e)}`.slice(0, 200)], steps: 0, calls: {}};
    }
    this.firings.push({step, decision: picked.decision, caseId: c.id, route, status: r.status, details: r.details.slice(0, 8), steps: r.steps, calls: {...r.calls}});
    return r;
  }

  summary(): RealismLoopSummary {
    const byStatus: RealismLoopSummary['byStatus'] = {};
    for (const f of this.firings) byStatus[f.status] = (byStatus[f.status] ?? 0) + 1;
    return {enabled: true, config: this.config, device: this.device, lifecycleMode: this.lifecycleMode, allowed: this.allowed.map((c) => c.id),
      refused: [...this.refused], firings: [...this.firings], byStatus};
  }
}

function applies(c: RealismCase, obs: DriverObservation, inputs?: RealismEnv['inputs']): boolean {
  try { return c.applies(obs, {inputs}); } catch { return false; }
}

/** Off-state summary (profile, config or missing device context). */
export function realismOff(reason: string, config?: RealismLoopConfig): RealismLoopSummary {
  return {enabled: false, reason, ...(config ? {config} : {}), allowed: [], refused: [], firings: [], byStatus: {}};
}

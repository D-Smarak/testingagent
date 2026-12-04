import {
  barrierRoles, evaluateScenarioChecks, scenarioRouteMatches,
  type BackendExpectation, type CrossDeviceExpectation, type CrossDeviceFinding, type Scenario, type ScenarioSees, type ScenarioStep,
  type ScenarioTimelineEntry, type ScenarioTimelines,
} from '../../../../contracts/src/index.ts';
import type {RewardSink} from '../flutter/explore-driver.ts';
import type {ScenarioClock} from './clock.ts';
import type {RoleObservation, RoleRunner} from './runner.ts';

/**
 * W10 X5.2 scenario orchestrator: runs one validated scenario across N role runners (each an `ExploreDriver` on this
 * worker, or a child session on another worker). Every role runs its steps concurrently; barriers hold roles until
 * all participants arrive; waits poll the role's own screen; after each step the cross-device and backend
 * expectations that hang on it start watching the observer / the backend until their deadline. Each role gets its own
 * timeline, and the run is judged afterwards by the pure X5.3 checks over those timelines — never by the
 * orchestrator's own opinion.
 */

/** Named, reviewed backend probes (API state). The fake social backend implements it in tests; a target's probes are
 *  declared per project and resolved device-side. Never returns secrets; values only. */
export interface ScenarioBackend {
  probe(name: string, params: Record<string, string>, account: string, signal?: AbortSignal): Promise<unknown>;
}

export type ScenarioExpectationResult = {id: string; kind: 'crossDevice' | 'backend'; status: 'passed' | 'failed' | 'not-evaluated'; triggeredAtMs?: number; atMs?: number; latencyMs?: number; detail: string};
export type ScenarioRoleSummary = {role: string; deviceId: string; kind: string; completedSteps: number; totalSteps: number; status: 'completed' | 'failed' | 'aborted'};
export type ScenarioRunResult = {
  scenarioId: string;
  verdict: 'passed' | 'failed' | 'blocked';
  summary: string;
  durationMs: number;
  roles: ScenarioRoleSummary[];
  failure?: {role: string; stepIndex: number; stepId?: string; reason: string; unsupported?: boolean};
  expectations: ScenarioExpectationResult[];
  checks: ReturnType<typeof evaluateScenarioChecks>;
  findings: CrossDeviceFinding[];
  timelines: ScenarioTimelines;
};

export type RunScenarioOptions = {
  clock: ScenarioClock;
  backend?: ScenarioBackend;
  reward?: RewardSink;
  signal?: AbortSignal;
  /** Poll interval for waits and watchers. */
  pollMs?: number;
};

class StepFailure extends Error {
  constructor(message: string, readonly unsupported = false) { super(message); }
}

const lower = (s: string) => s.toLowerCase();
export function seesMatch(sees: ScenarioSees, o: RoleObservation): boolean {
  if (!scenarioRouteMatches(sees.route, o.route)) return false;
  const present = o.labels.some(l => lower(l).includes(lower(sees.text)));
  return sees.absent ? !present : present;
}

function readPath(value: unknown, path: string): unknown {
  let cur: any = value;
  for (const part of path.split('.')) {
    if (cur == null) return undefined;
    cur = Array.isArray(cur) && part === 'length' ? cur.length : cur[part];
  }
  return cur;
}

const toValue = (v: unknown): number | string | boolean | null => (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean' ? v : v == null ? null : JSON.stringify(v).slice(0, 200));

export async function runScenario(scenario: Scenario, runners: Map<string, RoleRunner>, opts: RunScenarioOptions): Promise<ScenarioRunResult> {
  const {clock, backend, reward} = opts;
  const pollMs = Math.max(10, opts.pollMs ?? 500);
  const roleIds = scenario.roles.map(r => r.id);
  for (const r of roleIds) if (!runners.has(r)) throw Error(`No runner for role ${r}`);
  const account = new Map(scenario.roles.map(r => [r.id, r.account]));
  const start = clock.now();
  const run = new AbortController();
  const onOuterAbort = () => run.abort();
  opts.signal?.addEventListener('abort', onOuterAbort, {once: true});
  const signal = run.signal;

  const timelines: ScenarioTimelines = Object.fromEntries(roleIds.map(r => [r, [] as ScenarioTimelineEntry[]]));
  const record = (e: Omit<ScenarioTimelineEntry, 'atMs'> & {atMs?: number}) => {
    const entry = {...e, atMs: e.atMs ?? clock.now() - start} as ScenarioTimelineEntry;
    timelines[e.role].push(entry);
    return entry;
  };

  // Step completion (waitStep, expectation triggers).
  const done = new Map<string, number>();
  const doneWaiters = new Map<string, (() => void)[]>();
  const markDone = (id: string | undefined) => {
    if (!id) return;
    done.set(id, clock.now() - start);
    for (const w of doneWaiters.get(id) ?? []) w();
    doneWaiters.delete(id);
  };

  // Barriers.
  const barriers = new Map<string, {arrived: Set<string>; waiters: (() => void)[]}>();

  let failure: ScenarioRunResult['failure'];
  const fail = (role: string, stepIndex: number, step: ScenarioStep | undefined, reason: string, unsupported = false) => {
    if (!failure) failure = {role, stepIndex, ...(step?.id ? {stepId: step.id} : {}), reason, ...(unsupported ? {unsupported: true} : {})};
    run.abort();
  };

  /** Run fn with a deadline on the scenario clock; the per-call signal aborts on timeout or run abort. */
  async function within<T>(ms: number, what: string, fn: (s: AbortSignal) => Promise<T>): Promise<T> {
    const local = new AbortController();
    const relay = () => local.abort();
    signal.addEventListener('abort', relay, {once: true});
    let timedOut = false;
    const timer = clock.sleep(ms, local.signal).then(() => { timedOut = true; local.abort(); }, () => undefined);
    try {
      // The deadline side settles only on a real timeout; otherwise it never settles (no stray rejection).
      const deadline = timer.then(() => (timedOut ? Promise.reject(new StepFailure(`${what} timed out after ${ms} ms`)) : new Promise<never>(() => {})));
      const out = await Promise.race([fn(local.signal), deadline]);
      return out as T;
    } catch (e) {
      if (timedOut) throw new StepFailure(`${what} timed out after ${ms} ms`);
      throw e;
    } finally {
      signal.removeEventListener('abort', relay);
      local.abort();
    }
  }

  const watchers: Promise<ScenarioExpectationResult>[] = [];
  const crossByTrigger = new Map<string, CrossDeviceExpectation[]>();
  const backendByTrigger = new Map<string, BackendExpectation[]>();
  for (const e of scenario.expectations.crossDevice) (crossByTrigger.get(e.after.step) ?? crossByTrigger.set(e.after.step, []).get(e.after.step)!).push(e);
  for (const e of scenario.expectations.backend) (backendByTrigger.get(e.after.step) ?? backendByTrigger.set(e.after.step, []).get(e.after.step)!).push(e);
  const captures = new Map<string, unknown>();

  async function watchCross(e: CrossDeviceExpectation, trigger: number): Promise<ScenarioExpectationResult> {
    const runner = runners.get(e.observer)!;
    const deadline = trigger + e.withinMs;
    for (;;) {
      if (signal.aborted) return {id: e.id, kind: 'crossDevice', status: 'not-evaluated', triggeredAtMs: trigger, detail: 'Run aborted before the expectation was decided'};
      let o: RoleObservation;
      try { o = await runner.observe(signal); } catch (err: any) {
        if (signal.aborted) continue;
        return {id: e.id, kind: 'crossDevice', status: 'failed', triggeredAtMs: trigger, detail: `Observer ${e.observer} could not observe: ${String(err?.message ?? err).slice(0, 200)}`};
      }
      const at = clock.now() - start;
      record({role: e.observer, kind: 'expectation', stepId: e.id, route: o.route, labels: o.labels, atMs: at});
      if (seesMatch(e.sees, o)) {
        if (at - trigger > e.withinMs) return {id: e.id, kind: 'crossDevice', status: 'failed', triggeredAtMs: trigger, atMs: at, latencyMs: at - trigger, detail: `${e.observer} saw "${e.sees.text}" only after ${at - trigger} ms (limit ${e.withinMs} ms)`};
        return {id: e.id, kind: 'crossDevice', status: 'passed', triggeredAtMs: trigger, atMs: at, latencyMs: at - trigger, detail: `${e.observer} ${e.sees.absent ? 'no longer sees' : 'sees'} "${e.sees.text}" ${at - trigger} ms after ${e.after.role}/${e.after.step}`};
      }
      if (at >= deadline) return {id: e.id, kind: 'crossDevice', status: 'failed', triggeredAtMs: trigger, atMs: at, detail: `${e.observer} did not ${e.sees.absent ? 'lose' : 'see'} "${e.sees.text}" within ${e.withinMs} ms of ${e.after.role}/${e.after.step}`};
      try { await clock.sleep(Math.min(pollMs, Math.max(1, deadline - at)), signal); } catch { /* aborted: loop reports not-evaluated */ }
    }
  }

  function backendHolds(e: BackendExpectation, value: unknown): boolean {
    const x = e.expect;
    if (x.equals !== undefined && value !== x.equals) return false;
    if (x.atLeast !== undefined && !(typeof value === 'number' && value >= x.atLeast)) return false;
    if (x.atMost !== undefined && !(typeof value === 'number' && value <= x.atMost)) return false;
    if (x.deltaFrom !== undefined) {
      const base = captures.get(x.deltaFrom);
      if (typeof base !== 'number' || typeof value !== 'number' || value - base !== x.delta) return false;
    }
    return true;
  }

  async function watchBackend(e: BackendExpectation, trigger: number): Promise<ScenarioExpectationResult> {
    if (!backend) return {id: e.id, kind: 'backend', status: 'not-evaluated', triggeredAtMs: trigger, detail: `No backend probe client on this worker for ${e.probe}`};
    const as = account.get(e.as ?? e.after.role)!;
    const deadline = trigger + e.withinMs;
    let last: unknown;
    for (;;) {
      if (signal.aborted) return {id: e.id, kind: 'backend', status: 'not-evaluated', triggeredAtMs: trigger, detail: 'Run aborted before the expectation was decided'};
      try { last = readPath(await backend.probe(e.probe, e.params, as, signal), e.path); } catch (err: any) {
        if (signal.aborted) continue;
        last = `error: ${String(err?.message ?? err).slice(0, 120)}`;
      }
      const at = clock.now() - start;
      const role = e.as ?? e.after.role;
      record({role, kind: 'backend', stepId: e.id, name: `${e.probe}.${e.path}`, value: toValue(last), atMs: at});
      if (backendHolds(e, last)) return {id: e.id, kind: 'backend', status: 'passed', triggeredAtMs: trigger, atMs: at, latencyMs: at - trigger, detail: `${e.probe}.${e.path} = ${JSON.stringify(last)}`};
      if (at >= deadline) return {id: e.id, kind: 'backend', status: 'failed', triggeredAtMs: trigger, atMs: at, detail: `${e.probe}.${e.path} = ${JSON.stringify(last)} after ${e.withinMs} ms; expected ${JSON.stringify(e.expect)}`};
      try { await clock.sleep(Math.min(pollMs, Math.max(1, deadline - at)), signal); } catch { /* aborted */ }
    }
  }

  const triggerExpectations = (stepId: string | undefined) => {
    if (!stepId) return;
    const at = clock.now() - start;
    for (const e of crossByTrigger.get(stepId) ?? []) watchers.push(watchCross(e, at));
    for (const e of backendByTrigger.get(stepId) ?? []) watchers.push(watchBackend(e, at));
  };

  const progress = new Map(roleIds.map(r => [r, 0]));

  /** W11: an `optional` ui/waitFor step that fails (not an abort, not an unsupported step) is recorded as skipped and the role goes on. */
  async function execStep(role: string, step: ScenarioStep, index: number): Promise<void> {
    try {
      await execStepInner(role, step, index);
    } catch (e: any) {
      const optional = (step.kind === 'ui' || step.kind === 'waitFor') && step.optional === true;
      if (!optional || !(e instanceof StepFailure) || e.unsupported || signal.aborted || failure) throw e;
      record({role, kind: 'step', stepId: step.id, stepIndex: index, action: step.kind === 'ui' ? step.step.action : 'waitFor', ok: true, skipped: true, error: e.message});
    }
  }

  async function execStepInner(role: string, step: ScenarioStep, index: number): Promise<void> {
    const runner = runners.get(role)!;
    switch (step.kind) {
      case 'ui': {
        const budget = step.timeoutMs ?? (step.step.action === 'wait' ? step.step.ms + 30_000 : 30_000);
        const r = await within(budget, `Step ${index} (${step.step.action})`, s => runner.runStep(step.step, s));
        record({role, kind: 'step', stepId: step.id, stepIndex: index, action: step.step.action, ...(r.typed ? {typed: r.typed} : {}), ok: r.ok,
          route: r.observation?.route ?? null, ...(r.observation ? {labels: r.observation.labels} : {}), ...(r.error ? {error: r.error} : {})});
        if (!r.ok) throw new StepFailure(r.error ?? 'Step failed', !!r.unsupported);
        return;
      }
      case 'barrier': {
        const participants = barrierRoles(scenario, step);
        const b = barriers.get(step.name) ?? barriers.set(step.name, {arrived: new Set(), waiters: []}).get(step.name)!;
        b.arrived.add(role);
        record({role, kind: 'barrier', stepId: step.id ?? `barrier:${step.name}`, stepIndex: index, action: `arrive:${step.name}`, ok: true});
        if (participants.every(p => b.arrived.has(p))) {
          for (const w of b.waiters.splice(0)) w();
          reward?.observe({kind: 'milestone', step: index, source: 'scenario', key: `${scenario.id}:${step.name}`});
        } else {
          await within(step.timeoutMs, `Barrier ${step.name}`, s => new Promise<void>((resolve, reject) => {
            b.waiters.push(resolve);
            s.addEventListener('abort', () => reject(new StepFailure(`Barrier ${step.name} aborted`)), {once: true});
          })).catch(e => {
            const missing = participants.filter(p => !b.arrived.has(p));
            throw new StepFailure(`${e.message}; still waiting for ${missing.join(', ')}`);
          });
        }
        record({role, kind: 'barrier', stepId: step.id ?? `barrier:${step.name}`, stepIndex: index, action: `release:${step.name}`, ok: true});
        return;
      }
      case 'waitFor': {
        await within(step.timeoutMs, `waitFor "${step.sees.text}"`, async s => {
          for (;;) {
            const o = await runner.observe(s);
            record({role, kind: 'observe', stepId: step.id, stepIndex: index, route: o.route, labels: o.labels});
            if (seesMatch(step.sees, o)) return;
            await clock.sleep(pollMs, s);
          }
        });
        record({role, kind: 'step', stepId: step.id, stepIndex: index, action: 'waitFor', ok: true});
        return;
      }
      case 'waitStep': {
        if (!done.has(step.after.step)) {
          await within(step.timeoutMs, `waitStep ${step.after.role}/${step.after.step}`, s => new Promise<void>((resolve, reject) => {
            (doneWaiters.get(step.after.step) ?? doneWaiters.set(step.after.step, []).get(step.after.step)!).push(resolve);
            s.addEventListener('abort', () => reject(new StepFailure('waitStep aborted')), {once: true});
          }));
        }
        record({role, kind: 'step', stepId: step.id, stepIndex: index, action: 'waitStep', ok: true});
        return;
      }
      case 'lifecycle': {
        const ok = await within(step.timeoutMs ?? 15_000, `lifecycle ${step.event}`, s => runner.lifecycle(step.event, s));
        record({role, kind: 'lifecycle', stepId: step.id, stepIndex: index, action: step.event, ok});
        if (!ok) throw new StepFailure(`Runner ${runner.kind} does not support lifecycle ${step.event}`, true);
        return;
      }
      case 'captureUi': {
        const o = await within(step.timeoutMs ?? 10_000, `capture ${step.name}`, s => runner.observe(s));
        const re = new RegExp(step.pattern);
        const hit = scenarioRouteMatches(step.route, o.route) ? o.labels.map(l => re.exec(l)).find(Boolean) : undefined;
        const n = hit ? Number(String(hit[1]).replace(/[,\s]/g, '')) : NaN;
        const value = Number.isFinite(n) ? n : hit ? hit[1] : null;
        captures.set(step.name, value);
        record({role, kind: 'capture', stepId: step.id, stepIndex: index, name: step.name, value, route: o.route, labels: o.labels, ok: value !== null});
        if (value === null) throw new StepFailure(`Capture ${step.name}: no label matches ${step.pattern}${step.route ? ` on ${step.route}` : ''}`);
        return;
      }
      case 'captureBackend': {
        if (!backend) throw new StepFailure(`No backend probe client on this worker for ${step.probe}`, true);
        const raw = await within(step.timeoutMs ?? 10_000, `probe ${step.probe}`, s => backend.probe(step.probe, step.params, account.get(role)!, s));
        const value = toValue(readPath(raw, step.path));
        captures.set(step.name, value);
        record({role, kind: 'capture', stepId: step.id, stepIndex: index, name: step.name, value, ok: value !== null});
        if (value === null) throw new StepFailure(`Capture ${step.name}: ${step.probe} has no ${step.path}`);
        return;
      }
    }
  }

  const roleStatus = new Map<string, ScenarioRoleSummary['status']>();
  async function runRole(role: string) {
    const steps = scenario.steps[role] ?? [];
    for (let i = 0; i < steps.length; i++) {
      if (signal.aborted) { roleStatus.set(role, 'aborted'); return; }
      try {
        await execStep(role, steps[i], i);
      } catch (e: any) {
        // Another role failed first (the run is aborting): this role stops, it did not fail.
        if (failure) { roleStatus.set(role, 'aborted'); return; }
        roleStatus.set(role, 'failed');
        fail(role, i, steps[i], String(e?.message ?? e).slice(0, 400), e instanceof StepFailure && e.unsupported);
        return;
      }
      progress.set(role, i + 1);
      markDone(steps[i].id);
      triggerExpectations(steps[i].id);
    }
    roleStatus.set(role, 'completed');
  }

  try {
    await Promise.all(roleIds.map(runRole));
    // Watchers registered by the last steps may still be running; they end at their own deadlines.
    const expectations: ScenarioExpectationResult[] = [];
    for (let i = 0; i < watchers.length; i++) expectations.push(await watchers[i]);
    const triggered = new Set(expectations.map(e => e.id));
    for (const e of scenario.expectations.crossDevice) if (!triggered.has(e.id)) expectations.push({id: e.id, kind: 'crossDevice', status: 'not-evaluated', detail: `Trigger step ${e.after.role}/${e.after.step} never completed`});
    for (const e of scenario.expectations.backend) if (!triggered.has(e.id)) expectations.push({id: e.id, kind: 'backend', status: 'not-evaluated', detail: `Trigger step ${e.after.role}/${e.after.step} never completed`});
    const checks = failure ? [] : evaluateScenarioChecks(scenario, timelines);
    const findings = checks.flatMap(c => c.findings);
    const failedExp = expectations.filter(e => e.status === 'failed');
    const unevaluated = expectations.filter(e => e.status === 'not-evaluated');
    const verdict: ScenarioRunResult['verdict'] = failure?.unsupported ? 'blocked'
      : failure || failedExp.length || findings.length ? 'failed'
      : unevaluated.length ? 'blocked' : 'passed';
    if (verdict === 'passed') reward?.observe({kind: 'scenario-complete', step: 0, source: 'scenario', key: scenario.id});
    const summary = verdict === 'passed'
      ? `Scenario ${scenario.id} passed: ${roleIds.length} roles, ${expectations.length} expectations, ${checks.length} checks`
      : failure ? `Scenario ${scenario.id} ${verdict}: ${failure.role} step ${failure.stepIndex}${failure.stepId ? ` (${failure.stepId})` : ''}: ${failure.reason}`
      : `Scenario ${scenario.id} ${verdict}: ${failedExp.length} expectation(s) failed, ${findings.length} check finding(s), ${unevaluated.length} not evaluated`;
    return {
      scenarioId: scenario.id, verdict, summary, durationMs: clock.now() - start,
      roles: roleIds.map(r => ({role: r, deviceId: runners.get(r)!.deviceId, kind: runners.get(r)!.kind, completedSteps: progress.get(r)!, totalSteps: (scenario.steps[r] ?? []).length, status: roleStatus.get(r) ?? 'aborted'})),
      ...(failure ? {failure} : {}), expectations, checks, findings, timelines,
    };
  } finally {
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }
}

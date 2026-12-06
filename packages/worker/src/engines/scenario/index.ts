import fs from 'node:fs';
import path from 'node:path';
import {planScenarioJob, scenarioLaneDecision, TEST_ACCOUNT_USERNAME, testAccountUsername, testAccountsOnly, type EngineResult, type ScenarioRole, type SessionCommand} from '../../../../contracts/src/index.ts';
import type {LeaseGuard} from '../../lease.ts';
import {api, evidence, evidenceDir} from '../../runtime.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import type {EngineContext} from '../types.ts';
import type {ExploreDriver} from '../flutter/explore-driver.ts';
import {realClock, type ScenarioClock} from './clock.ts';
import {runScenario, type ScenarioBackend, type ScenarioRunResult} from './orchestrator.ts';
import {DriverRoleRunner, SessionRoleRunner, type RoleRunner, type ScenarioRelay, type ScenarioSecrets} from './runner.ts';

export {runScenario} from './orchestrator.ts';

/**
 * W10 X5.2 engine `mobile-scenario`. Device class, synthetic lanes only. The coordinator has already leased every
 * bound device (sorted, all or nothing) and the scenario's account leases under one fence; this engine builds one
 * role runner per role and runs the orchestrator.
 *
 * Drivers come from the X0.3 seam: a platform registers a factory here (`registerScenarioDriver`). The worker
 * registers its adapters at start (`registerWorkerScenarioDrivers` in `android-driver.ts`: Android today; iOS roles
 * run cross-worker through the companion's session job). A platform without an adapter on this worker is reported
 * `blocked` with the missing adapter named — the engine never falls back to raw device calls.
 */
/** What a driver factory gets besides the binding: the lease guard and the role's synthetic account (in memory only). */
export type ScenarioDriverContext = {guard?: LeaseGuard; account?: Record<string, string>};
export type ScenarioDriverFactory = (binding: {role: ScenarioRole; deviceId: string}, job: any, signal?: AbortSignal, ctx?: ScenarioDriverContext) => Promise<ExploreDriver>;
const DRIVERS = new Map<string, ScenarioDriverFactory>();
export function registerScenarioDriver(platform: 'android' | 'ios', factory: ScenarioDriverFactory) { DRIVERS.set(platform, factory); }
export const scenarioDriverPlatforms = () => [...DRIVERS.keys()].sort();

/** Cross-worker relay over the fenced coordinator routes (`apps/coordinator/src/routes/scenario.ts`). */
export class HttpScenarioRelay implements ScenarioRelay {
  constructor(private readonly job: any) {}
  async createChildren(): Promise<{id: string; role: string; status: string}[]> {
    return (await api('/api/v1/worker/scenario/children', {jobId: this.job.id, fence: this.job.fence}, this.job)).children;
  }
  async childStatus(): Promise<{id: string; role: string; status: string}[]> {
    return (await api('/api/v1/worker/scenario/children/status', {jobId: this.job.id, fence: this.job.fence}, this.job)).children;
  }
  async stopChildren() { await api('/api/v1/worker/scenario/stop-children', {jobId: this.job.id, fence: this.job.fence}, this.job).catch(() => undefined); }
  async command(childJobId: string, command: SessionCommand, timeoutMs: number, signal?: AbortSignal) {
    const r = await api('/api/v1/worker/scenario/command', {jobId: this.job.id, fence: this.job.fence, childJobId, command, timeoutMs}, this.job, 'POST', {timeoutMs: timeoutMs + 5000, signal});
    return {status: r.status, result: r.result};
  }
}

const blocked = (summary: string, details: Record<string, unknown> = {}): EngineResult => ({status: 'blocked', summary, evidence: [], details: {policyBlocked: false, ...details}});

export type ScenarioJobDeps = {
  clock?: ScenarioClock;
  relay?: HttpScenarioRelay;
  childWaitMs?: number;
  /** Named, reviewed backend probes for this lane (the direct packets pass the fixture's; none on a plain worker). */
  backend?: ScenarioBackend;
  /** Driver factories by platform (default: the ones registered on this worker). */
  drivers?: ReadonlyMap<string, ScenarioDriverFactory>;
  /** Synthetic accounts by account role (default: resolved from the environment's `accounts` through OpenBao). */
  accounts?: Record<string, Record<string, string>>;
  pollMs?: number;
};

/** `{{secret:<account>.<field>}}` resolution limited to the accounts the scenario's own roles sign in. */
export function scenarioSecrets(roles: readonly ScenarioRole[], accounts: Record<string, Record<string, string>>, usernames: Record<string, string> = {}): ScenarioSecrets {
  const allowed = new Set(roles.map(r => r.account));
  return (account, field) => {
    if (!allowed.has(account)) return undefined;
    // D-42: a username from the job input (a prompt run's validated test-account names) comes before the local config.
    if (field === 'username') {
      const fromInput = usernames[account];
      if (fromInput && TEST_ACCOUNT_USERNAME.test(fromInput) && testAccountUsername(account) === fromInput) return fromInput;
    }
    return typeof accounts[account]?.[field] === 'string' && accounts[account][field] ? accounts[account][field] : undefined;
  };
}

/** Plan, admit, prepare every role and run the scenario; `blocked` when it cannot run here (named reason). */
export async function runScenarioJob(job: any, signal?: AbortSignal, ctx?: EngineContext, deps: ScenarioJobDeps = {}): Promise<{blocked: EngineResult} | {result: ScenarioRunResult}> {
  const envName = job.environment?.name ?? 'local';
  let plan: ReturnType<typeof planScenarioJob>;
  try { plan = planScenarioJob(job.input, job.device_id, envName); } catch (e: any) {
    return {blocked: blocked(`Invalid mobile-scenario input: ${String(e?.message ?? e).slice(0, 400)}`, {policyBlocked: true, errorClass: 'scenario-invalid'})};
  }
  const lane = scenarioLaneDecision(plan.scenario, {name: envName, kind: job.environment?.kind ?? 'local'}, {testAccountsOnly: testAccountsOnly(job.environment?.config?.accounts), clearState: job.input?.clearState === true});
  if (!lane.allowed) return {blocked: blocked(lane.reason, {policyBlocked: true, errorClass: lane.code})};
  if (plan.input.clearState && !job.environment?.safety?.allowClearState) {
    return {blocked: blocked('clearState is disabled by environment policy', {policyBlocked: true, errorClass: 'clear-state-disabled'})};
  }
  const drivers = deps.drivers ?? DRIVERS;
  const roleOf = new Map(plan.scenario.roles.map(r => [r.id, r]));
  const missing = [...new Set(plan.input.devices.map(d => roleOf.get(d.role)!.platform).filter(p => !drivers.has(p)))];
  if (missing.length) {
    return {blocked: blocked(`No ExploreDriver adapter registered for ${missing.join(', ')} on this worker (W10 X0.3 seam); the device run is a proof packet for the device site`,
      {errorClass: 'driver-unavailable', platforms: missing, scenarioId: plan.scenario.id})};
  }

  const clock = deps.clock ?? realClock();
  const runners = new Map<string, RoleRunner>();
  const relay = plan.input.mode === 'cross-worker' ? deps.relay ?? new HttpScenarioRelay(job) : undefined;
  const localAccounts = [...new Set(plan.input.devices.map(d => roleOf.get(d.role)!.account))].sort();
  const accounts = deps.accounts ?? (localAccounts.length ? (await resolveAccounts(job, localAccounts)).found : {});
  const secrets = scenarioSecrets(plan.scenario.roles, accounts, plan.input.usernames);
  try {
    for (const d of plan.input.devices) {
      const role = roleOf.get(d.role)!;
      let driver: ExploreDriver;
      try {
        driver = await drivers.get(role.platform)!({role, deviceId: d.deviceId}, job, signal, {guard: ctx?.guard, account: accounts[role.account]});
      } catch (e: any) {
        if (signal?.aborted || e?.name === 'LeaseExpiredError') throw e;
        return {blocked: blocked(`Device setup for role ${role.id} failed: ${String(e?.message ?? e).slice(0, 300)}`,
          {errorClass: e?.policyBlocked || e?.deviceCommandRefused ? 'device-policy' : 'driver-setup-failed', policyBlocked: !!(e?.policyBlocked || e?.deviceCommandRefused), role: role.id, scenarioId: plan.scenario.id})};
      }
      runners.set(d.role, new DriverRoleRunner(d.role, driver, clock, {secrets}));
    }
    if (relay) {
      const children = await relay.createChildren();
      const deadline = Date.now() + (deps.childWaitMs ?? 120_000);
      let status = children;
      while (status.some(c => c.status === 'queued') && Date.now() < deadline && !signal?.aborted) {
        await clock.sleep(2000, signal);
        status = await relay.childStatus();
      }
      const notRunning = status.filter(c => c.status !== 'running');
      if (notRunning.length) return {blocked: blocked(`Child sessions not running: ${notRunning.map(c => `${c.role}=${c.status}`).join(', ')}`, {errorClass: 'cross-worker-children', scenarioId: plan.scenario.id})};
      for (const r of plan.remote) {
        const child = status.find(c => c.role === r.role)!;
        runners.set(r.role, new SessionRoleRunner(r.role, r.deviceId ?? 'browser', child.id, relay));
      }
    }
    return {result: await runScenario(plan.scenario, runners, {clock, signal, pollMs: deps.pollMs ?? 750, backend: deps.backend})};
  } finally {
    for (const r of runners.values()) await r.close().catch(() => undefined);
    await relay?.stopChildren();
  }
}

export async function mobileScenario(job: any, signal?: AbortSignal, ctx?: EngineContext, deps: ScenarioJobDeps = {}): Promise<EngineResult> {
  const out = await runScenarioJob(job, signal, ctx, deps);
  return 'blocked' in out ? out.blocked : toEngineResult(job, out.result);
}

async function toEngineResult(job: any, r: ScenarioRunResult): Promise<EngineResult> {
  const dir = evidenceDir(job.id);
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, 'scenario-run.json');
  fs.writeFileSync(file, JSON.stringify(r, null, 2));
  return {
    status: r.verdict,
    summary: r.summary,
    evidence: [await evidence(file, 'application/json')],
    details: {
      scenarioId: r.scenarioId, verdict: r.verdict, durationMs: r.durationMs, roles: r.roles, failure: r.failure,
      expectations: r.expectations.map(e => ({id: e.id, kind: e.kind, status: e.status, latencyMs: e.latencyMs})),
      checks: r.checks.map(c => ({checkId: c.checkId, kind: c.kind, passed: c.passed, findings: c.findings.length})),
      findings: r.findings.slice(0, 20),
      ...(r.verdict === 'blocked' ? {errorClass: r.failure?.unsupported ? 'scenario-step-unsupported' : 'scenario-not-evaluated'} : {}),
    },
  };
}

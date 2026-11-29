import fs from 'node:fs';
import path from 'node:path';
import {planScenarioJob, scenarioLaneDecision, type EngineResult, type ScenarioRole, type SessionCommand} from '../../../../contracts/src/index.ts';
import {api, evidence, evidenceDir} from '../../runtime.ts';
import type {EngineContext} from '../types.ts';
import type {ExploreDriver} from '../flutter/explore-driver.ts';
import {realClock, type ScenarioClock} from './clock.ts';
import {runScenario, type ScenarioRunResult} from './orchestrator.ts';
import {DriverRoleRunner, SessionRoleRunner, type RoleRunner, type ScenarioRelay} from './runner.ts';

export {runScenario} from './orchestrator.ts';

/**
 * W10 X5.2 engine `mobile-scenario`. Device class, synthetic lanes only. The coordinator has already leased every
 * bound device (sorted, all or nothing) and the scenario's account leases under one fence; this engine builds one
 * role runner per role and runs the orchestrator.
 *
 * Drivers come from the X0.3 seam: a platform registers a factory here (`registerScenarioDriver`). Until the Android
 * and companion adapters register, a device job is reported `blocked` with the missing adapter named — the engine
 * never falls back to raw device calls. Device runs are proof packets for the site that has the devices.
 */
export type ScenarioDriverFactory = (binding: {role: ScenarioRole; deviceId: string}, job: any, signal?: AbortSignal) => Promise<ExploreDriver>;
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

export async function mobileScenario(job: any, signal?: AbortSignal, _ctx?: EngineContext, deps: {clock?: ScenarioClock; relay?: HttpScenarioRelay; childWaitMs?: number} = {}): Promise<EngineResult> {
  const envName = job.environment?.name ?? 'local';
  let plan: ReturnType<typeof planScenarioJob>;
  try { plan = planScenarioJob(job.input, job.device_id, envName); } catch (e: any) {
    return blocked(`Invalid mobile-scenario input: ${String(e?.message ?? e).slice(0, 400)}`, {policyBlocked: true, errorClass: 'scenario-invalid'});
  }
  const lane = scenarioLaneDecision(plan.scenario, {name: envName, kind: job.environment?.kind ?? 'local'});
  if (!lane.allowed) return blocked(lane.reason, {policyBlocked: true, errorClass: lane.code});
  const roleOf = new Map(plan.scenario.roles.map(r => [r.id, r]));
  const missing = [...new Set(plan.input.devices.map(d => roleOf.get(d.role)!.platform).filter(p => !DRIVERS.has(p)))];
  if (missing.length) return blocked(`No ExploreDriver adapter registered for ${missing.join(', ')} on this worker (W10 X0.3 seam); the device run is a proof packet for the device site`,
    {errorClass: 'driver-unavailable', platforms: missing, scenarioId: plan.scenario.id});

  const clock = deps.clock ?? realClock();
  const runners = new Map<string, RoleRunner>();
  const relay = plan.input.mode === 'cross-worker' ? deps.relay ?? new HttpScenarioRelay(job) : undefined;
  try {
    for (const d of plan.input.devices) {
      const role = roleOf.get(d.role)!;
      runners.set(d.role, new DriverRoleRunner(d.role, await DRIVERS.get(role.platform)!({role, deviceId: d.deviceId}, job, signal), clock));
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
      if (notRunning.length) return blocked(`Child sessions not running: ${notRunning.map(c => `${c.role}=${c.status}`).join(', ')}`, {errorClass: 'cross-worker-children', scenarioId: plan.scenario.id});
      for (const r of plan.remote) {
        const child = status.find(c => c.role === r.role)!;
        runners.set(r.role, new SessionRoleRunner(r.role, r.deviceId ?? 'browser', child.id, relay));
      }
    }
    const result = await runScenario(plan.scenario, runners, {clock, signal, pollMs: 750});
    return toEngineResult(job, result);
  } finally {
    for (const r of runners.values()) await r.close().catch(() => undefined);
    await relay?.stopChildren();
  }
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

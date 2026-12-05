import type {Measurement} from './night-guard.ts';
import {decide, summarize as summarizeGuard} from './night-guard.ts';
import {assignSlot, assignmentKey, type Area} from './night-rotation.ts';
import {classify, entryFor, saveState, slotClosed, summarize, type CampaignState, type Entry, type GuardStop} from './night-state.ts';

export type Client = {
  createJob(body: Record<string, unknown>): Promise<{id: string}>;
  getJob(id: string): Promise<any>;
  cancelJob(id: string): Promise<void>;
};
export type Timing = {slotMs: number; gapMs: number; pollMs: number; guardIntervalMs: number; guardRetryMs: number; lostMs: number};
export type Deps = {
  client: Client;
  measure: () => Promise<Measurement>;
  /** Resolves after ms, or early when the signal aborts. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
  stateFile: string;
  save?: (file: string, state: CampaignState) => void;
};
export type Options = {areas: Area[]; timing: Timing; projectId: string; packageName: string; targetId: string; environment: string; clearGuardStop?: boolean};

export const TERMINAL = new Set(['passed', 'failed', 'blocked', 'cancelled', 'interrupted']);

/** Body of POST /api/v1/jobs: the same shape `bin/testingagent test` builds. No credentials: `authRole` is resolved by the coordinator. */
export function jobBody(e: Entry, state: CampaignState, o: Pick<Options, 'projectId' | 'packageName' | 'targetId' | 'environment'>) {
  const c = state.config;
  return {
    projectId: o.projectId, engine: 'mobile-explore', deviceId: e.device, environment: o.environment, packageName: o.packageName, targetId: o.targetId,
    input: {buildJobId: c.buildJobId, buildSha256: c.buildSha256, explorerProfile: 'w10', maxMinutes: c.slotMinutes, seed: e.seed,
      clearState: false, authRole: e.role, persona: e.persona, goals: [e.goal]},
  };
}

export async function runCampaign(state: CampaignState, o: Options, deps: Deps): Promise<{exitCode: number; state: CampaignState}> {
  const {client, now, log, sleep} = deps, t = o.timing;
  const persist = () => (deps.save ?? saveState)(deps.stateFile, state);
  const iso = () => new Date(now()).toISOString();
  const cfg = {devices: state.config.devices, roles: state.config.roles, areas: o.areas, hold: state.config.hold};

  if (state.stoppedByGuard) {
    if (!o.clearGuardStop) {
      log(`REFUSED state file is stopped by the health guard (${state.stoppedByGuard.at}); inspect it, then pass --clear-guard-stop`);
      return {exitCode: 3, state};
    }
    (state.guardStopHistory ??= []).push(state.stoppedByGuard);
    delete state.stoppedByGuard;
    log('guard-stop cleared by operator');
    persist();
  }

  const halt = new AbortController();
  let stop: GuardStop | undefined;

  const guardCheck = async (): Promise<boolean> => {
    const first = await deps.measure();
    state.lastGuard = first;
    log(`guard medians ${summarizeGuard(first)} flagged=${first.flagged}`);
    if (!first.flagged) return true;
    await sleep(t.guardRetryMs, halt.signal);
    if (halt.signal.aborted) return true;
    const second = await deps.measure();
    state.lastGuard = second;
    log(`guard recheck ${summarizeGuard(second)} flagged=${second.flagged}`);
    const d = decide(first, second);
    if (!d.stop) return true;
    stop = {at: iso(), reason: d.reason!, first, second, cancelled: []};
    log(`GUARD STOP reason=${d.reason}`);
    halt.abort();
    return false;
  };
  const guardLoop = async () => {
    while (!halt.signal.aborted) {
      await sleep(t.guardIntervalMs, halt.signal);
      if (halt.signal.aborted) return;
      await guardCheck().catch(e => log(`guard error ${(e as Error).message}`));
    }
  };

  const runEntry = async (e: Entry) => {
    if (e.outcome) return;
    if (!e.jobId) {
      if (stop) return;
      let job: {id: string} | undefined, err: unknown;
      for (let i = 0; i < 3 && !job && !stop; i++) {
        try { job = await client.createJob(jobBody(e, state, o)); } catch (x) { err = x; log(`slot=${e.slot} device=${e.device} create-error ${(x as Error).message}`); await sleep(t.pollMs, halt.signal); }
      }
      if (!job) {
        if (stop) return;
        Object.assign(e, {outcome: 'blocked', class: 'create-failed', status: 'not-created', endedAt: iso()});
        persist();
        log(`slot=${e.slot} device=${e.device} outcome=blocked class=create-failed ${(err as Error)?.message ?? ''}`);
        return;
      }
      e.jobId = job.id; e.startedAt = iso();
      persist();
      log(`slot=${e.slot} device=${e.device} role=${e.role} area=${e.area} persona=${e.persona} seed=${e.seed} job=${e.jobId} started`);
    } else {
      log(`slot=${e.slot} device=${e.device} job=${e.jobId} re-attached`);
    }
    let lastKey = '', lastChange = now();
    while (!stop) {
      let job: any;
      try { job = await client.getJob(e.jobId!); } catch (err) { log(`slot=${e.slot} device=${e.device} job=${e.jobId} read-error ${(err as Error).message}`); }
      if (job) {
        if (TERMINAL.has(job.status)) {
          Object.assign(e, classify(job), {endedAt: iso()});
          persist();
          log(`slot=${e.slot} device=${e.device} job=${e.jobId} outcome=${e.outcome} status=${e.status}${e.class ? ` class=${e.class}` : ''}`);
          return;
        }
        const key = `${job.status}|${job.updated_at ?? job.updatedAt ?? ''}`;
        if (key !== lastKey) { lastKey = key; lastChange = now(); }
      }
      if (now() - lastChange > t.lostMs) {
        await client.cancelJob(e.jobId!).catch(err => log(`cancel error job=${e.jobId} ${(err as Error).message}`));
        Object.assign(e, {outcome: 'lost', class: 'lost', status: lastKey.split('|')[0] || 'unknown', endedAt: iso()});
        persist();
        log(`slot=${e.slot} device=${e.device} job=${e.jobId} outcome=lost class=lost`);
        return;
      }
      await sleep(t.pollMs, halt.signal);
    }
  };

  const stopCampaign = async () => {
    const s = stop!;
    for (const e of Object.values(state.entries)) {
      if (!e.jobId || e.outcome) continue;
      await client.cancelJob(e.jobId).then(() => s.cancelled.push(e.jobId!), err => log(`cancel error job=${e.jobId} ${(err as Error).message}`));
      Object.assign(e, {outcome: 'cancelled', class: 'guard-stop', endedAt: iso()});
      log(`slot=${e.slot} device=${e.device} job=${e.jobId} cancelled by guard`);
    }
    state.stoppedByGuard = s;
    persist();
    return {exitCode: 3, state};
  };

  log(`campaign start slots=${state.plannedSlots} devices=${state.config.devices.join(',')} roles=${state.config.roles.join(',')}`);
  await guardCheck();
  persist();
  if (stop) return stopCampaign();
  const guard = guardLoop();

  try {
    for (let slot = 0; slot < state.plannedSlots && !stop; slot++) {
      const assigns = assignSlot(cfg, slot);
      if (slotClosed(state, assigns)) continue;
      log(`slot=${slot} start`);
      await Promise.all(assigns.map(a => runEntry(entryFor(state, a))));
      if (stop) break;
      persist();
      if (slot < state.plannedSlots - 1) await sleep(t.gapMs, halt.signal);
    }
  } finally {
    halt.abort();
    await guard;
  }
  if (stop) return stopCampaign();
  state.finishedAt = iso();
  persist();
  const s = summarize(state);
  log(`summary planned=${s.planned} finished=${s.finished} closedWithClass=${s.closedWithClass} open=${s.open} ratio=${s.ratio.toFixed(3)} bar90=${s.barMet} classes=${JSON.stringify(s.byClass)}`);
  return {exitCode: s.barMet ? 0 : 4, state};
}
export {assignmentKey};

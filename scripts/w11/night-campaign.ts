import fs from 'node:fs';
import type {CapacityEntry, Measurement} from './night-guard.ts';
import {capacityEntry, decide, isDayWindow, summarize as summarizeGuard} from './night-guard.ts';
import {assignSlot, assignmentKey, type Area} from './night-rotation.ts';
import {classify, entryFor, recoveryCounts, retryable, saveState, slotClosed, slotRefused, summarize, type CampaignState, type Entry, type GuardStop, type Recovery} from './night-state.ts';

export type Client = {
  createJob(body: Record<string, unknown>): Promise<{id: string}>;
  getJob(id: string): Promise<any>;
  cancelJob(id: string): Promise<void>;
};
/**
 * Self-heal timings (all optional; defaults are the real minutes): `retryMinMs` slot time that must remain for a retry
 * (12 min), `offlineWaitMs` how long a slot waits for an offline device (5 min), `loadWaitMs` how long it waits for the
 * server's 1-minute load to fall to the CPU count (10 min), `stepMs` the step of both waits (30 s).
 */
export type Timing = {slotMs: number; gapMs: number; pollMs: number; guardIntervalMs: number; guardRetryMs: number; lostMs: number;
  retryMinMs?: number; offlineWaitMs?: number; loadWaitMs?: number; stepMs?: number};
export const SELF_HEAL_DEFAULTS = {retryMinMs: 12 * 60_000, offlineWaitMs: 5 * 60_000, loadWaitMs: 10 * 60_000, stepMs: 30_000};
export type Deps = {
  client: Client;
  measure: () => Promise<Measurement>;
  /** Resolves after ms, or early when the signal aborts. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
  stateFile: string;
  save?: (file: string, state: CampaignState) => void;
  /** Is the device connected (coordinator device list, fresh heartbeat)? Undefined = unknown (the slot goes on with it). Absent: no check. */
  deviceOnline?: (device: string) => Promise<boolean | undefined>;
  /** Server load: 1-minute load average and CPU count. Absent: no load care. */
  load?: () => {load1: number; cpus: number};
  /** Is this time inside the day window, where the 3x stop stands? Default: `isDayWindow` (05:15-13:15 UTC). */
  isDay?: (at: string) => boolean;
  /** Capacity record sink (D-39); default appends JSON lines to `<stateFile>.capacity.jsonl`. */
  capacity?: (entry: CapacityEntry) => void;
};
export type Options = {areas: Area[]; timing: Timing; projectId: string; packageName: string; targetId: string; environment: string; clearGuardStop?: boolean};

export const TERMINAL = new Set(['passed', 'failed', 'blocked', 'cancelled', 'interrupted']);

/** Body of POST /api/v1/jobs: the same shape `bin/testingagent test` builds. No credentials: `authRole` is resolved by the coordinator. */
export function jobBody(e: Entry, state: CampaignState, o: Pick<Options, 'projectId' | 'packageName' | 'targetId' | 'environment'>) {
  const c = state.config;
  return {
    projectId: o.projectId, engine: 'mobile-explore', deviceId: e.device, environment: o.environment, packageName: o.packageName, targetId: o.targetId,
    input: {buildJobId: c.buildJobId, buildSha256: c.buildSha256, explorerProfile: 'w10', maxMinutes: e.maxMinutes ?? c.slotMinutes, seed: e.seed,
      clearState: false, authRole: e.role, persona: e.persona, goals: [e.goal]},
  };
}

export async function runCampaign(state: CampaignState, o: Options, deps: Deps): Promise<{exitCode: number; state: CampaignState}> {
  const {client, now, log, sleep} = deps, t = o.timing;
  const persist = () => (deps.save ?? saveState)(deps.stateFile, state);
  const iso = () => new Date(now()).toISOString();
  const cfg = {devices: state.config.devices, roles: state.config.roles, areas: o.areas, hold: state.config.hold};
  const heal = {...SELF_HEAL_DEFAULTS, ...Object.fromEntries(Object.entries(t).filter(([k, x]) => k in SELF_HEAL_DEFAULTS && x !== undefined))} as typeof SELF_HEAL_DEFAULTS;
  const capacityFile = deps.stateFile + '.capacity.jsonl';
  const recordCapacity = deps.capacity ?? ((entry: CapacityEntry) => fs.appendFileSync(capacityFile, JSON.stringify(entry) + '\n'));
  let currentSlot: number | null = null;
  const runningJobs = () => Object.values(state.entries).filter(e => e.jobId && !e.outcome).length;
  const capacity = (m: Measurement, phase: CapacityEntry['phase']) => {
    try { recordCapacity(capacityEntry(m, currentSlot, phase, runningJobs())); } catch (e) { log(`capacity write error ${(e as Error).message}`); }
  };
  const recover = (r: Omit<Recovery, 'at'>) => {
    const rec: Recovery = {at: iso(), ...r};
    (state.recoveries ??= []).push(rec);
    log(`recovery slot=${r.slot} device=${r.device ?? '-'} kind=${r.kind} result=${r.result}${r.detail ? ` ${r.detail}` : ''}`);
    persist();
    return rec;
  };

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
    capacity(first, 'check');
    log(`guard medians ${summarizeGuard(first)} flagged=${first.flagged} alarm=${first.alarm} running=${runningJobs()}`);
    // D-39: above the 3x line is capacity data (recorded above), not a stop. Only a real failure is measured again.
    // By day (05:15-13:15 UTC) the 3x stop of CONTRACTS.md §4 stands.
    const day = (deps.isDay ?? isDayWindow)(first.at);
    if (!day && first.flagged && !first.alarm) log(`guard capacity: ${first.slow.length} URL(s) above factor x baseline with ${runningJobs()} job(s) running; recorded, campaign goes on`);
    if (!(day ? first.flagged : first.alarm)) return true;
    await sleep(t.guardRetryMs, halt.signal);
    if (halt.signal.aborted) return true;
    const second = await deps.measure();
    state.lastGuard = second;
    capacity(second, 'recheck');
    log(`guard recheck ${summarizeGuard(second)} flagged=${second.flagged} alarm=${second.alarm}`);
    const d = decide(first, second, day);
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

  /** One job of a slot cell (the first, or its retry): create or re-attach, then wait for a terminal status. */
  const runJob = async (e: Entry) => {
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

  /**
   * W11 self-heal: one retry per slot cell when the job ended for an infrastructure reason (`retryable`) and at least
   * `retryMinMs` of the slot remain; the retry's maxMinutes is cut to the remaining time. The cell keeps its final outcome.
   */
  const runEntry = async (e: Entry, slotStartMs: number) => {
    await runJob(e);
    if (stop || !e.outcome) return;
    const open = (state.recoveries ?? []).find(r => r.kind === 'retry' && r.slot === e.slot && r.device === e.device && r.result === 'started');
    if (open) {
      // A retry that was started before a resume: close its recovery record with the final outcome.
      open.result = `${e.outcome}${e.class ? ':' + e.class : ''}`;
      open.detail = `${open.detail ?? ''} retry-job=${e.jobId ?? 'none'}`.trim();
      persist();
      log(`recovery slot=${e.slot} device=${e.device} kind=retry result=${open.result}`);
      return;
    }
    if (!e.jobId || (e.retries?.length ?? 0) >= 1 || !retryable(e)) return;
    const firstStart = Date.parse((e.retries?.[0] ?? e).startedAt ?? '');
    const remaining = (Number.isFinite(firstStart) ? Math.min(slotStartMs, firstStart) : slotStartMs) + t.slotMs - now();
    if (remaining < heal.retryMinMs) {
      log(`slot=${e.slot} device=${e.device} job=${e.jobId} ${e.outcome}:${e.class ?? '-'} not retried: ${(Math.max(0, remaining) / 60000).toFixed(1)} min of the slot left`);
      return;
    }
    const slotMinutes = state.config.slotMinutes;
    const maxMinutes = Math.max(1, Math.min(slotMinutes, Math.floor((remaining / t.slotMs) * slotMinutes)));
    const prev = {jobId: e.jobId, startedAt: e.startedAt, endedAt: e.endedAt, outcome: e.outcome, class: e.class, status: e.status};
    (e.retries ??= []).push(prev);
    for (const k of ['jobId', 'startedAt', 'endedAt', 'outcome', 'class', 'status'] as const) delete e[k];
    e.maxMinutes = maxMinutes;
    const rec = recover({slot: e.slot, device: e.device, kind: 'retry', result: 'started', detail: `after ${prev.outcome}:${prev.class ?? '-'} job=${prev.jobId} maxMinutes=${maxMinutes}`});
    await runJob(e);
    if (!e.outcome) return; // guard stop while the retry ran: stopCampaign closes it
    rec.result = `${e.outcome}${e.class ? ':' + e.class : ''}`;
    rec.detail = `${rec.detail} retry-job=${e.jobId ?? 'none'}`;
    persist();
    log(`recovery slot=${e.slot} device=${e.device} kind=retry result=${rec.result} retry-job=${e.jobId ?? 'none'}`);
  };

  /** W11 self-care before a slot: wait (bounded) for the server load to fall, then for offline devices to come back. */
  const prepareSlot = async (slot: number, assigns: ReturnType<typeof assignSlot>) => {
    if (deps.load) {
      let l = deps.load();
      if (l.load1 > l.cpus) {
        const start = now();
        log(`slot=${slot} server load ${l.load1.toFixed(2)} > ${l.cpus} CPUs; waiting up to ${Math.round(heal.loadWaitMs / 1000)} s`);
        while (l.load1 > l.cpus && now() - start < heal.loadWaitMs && !stop) {
          await sleep(heal.stepMs, halt.signal);
          if (halt.signal.aborted) break;
          l = deps.load();
        }
        recover({slot, device: null, kind: 'load-wait', result: l.load1 > l.cpus ? 'still-high' : 'fell',
          detail: `load1=${l.load1.toFixed(2)} cpus=${l.cpus} waited=${Math.round((now() - start) / 1000)}s${l.load1 > l.cpus ? '; going on regardless (the health guard is the hard stop)' : ''}`});
      }
    }
    if (!deps.deviceOnline || stop) return;
    const online = async (device: string) => {
      try { return await deps.deviceOnline!(device); } catch (err) { log(`slot=${slot} device=${device} device-check error ${(err as Error).message}; going on with it`); return undefined; }
    };
    const pending = assigns.filter(a => { const e = state.entries[assignmentKey(a.slot, a.device)]; return !e?.jobId && !e?.outcome; });
    let offline: typeof pending = [];
    for (const a of pending) if (await online(a.device) === false) offline.push(a);
    if (!offline.length) return;
    const start = now();
    log(`slot=${slot} device(s) ${offline.map(a => a.device).join(',')} not connected; waiting up to ${Math.round(heal.offlineWaitMs / 1000)} s`);
    while (offline.length && now() - start < heal.offlineWaitMs && !stop) {
      await sleep(heal.stepMs, halt.signal);
      if (halt.signal.aborted) break;
      const still: typeof offline = [];
      for (const a of offline) {
        if (await online(a.device) === false) still.push(a);
        else recover({slot, device: a.device, kind: 'device-wait', result: 'back', detail: `connected after ${Math.round((now() - start) / 1000)}s`});
      }
      offline = still;
    }
    if (stop) return;
    for (const a of offline) {
      Object.assign(entryFor(state, a), {outcome: 'blocked', class: 'device-offline', status: 'not-created', endedAt: iso()});
      recover({slot, device: a.device, kind: 'device-wait', result: 'offline', detail: `not connected after ${Math.round((now() - start) / 1000)}s; slot closed blocked device-offline, no job created`});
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
      currentSlot = slot;
      await prepareSlot(slot, assigns);
      if (stop) break;
      const slotStartMs = now();
      await Promise.all(assigns.map(a => runEntry(entryFor(state, a), slotStartMs)));
      if (stop) break;
      persist();
      // A slot in which no job could run (every cell refused for an infrastructure reason: disk floor, device offline,
      // build missing) still takes its slot time. On 2026-12-05 the Mac's disk floor refused every job and the campaign
      // used up 11 slots in ten minutes; waiting gives the host time to recover and keeps the planned end.
      const left = slotStartMs + t.slotMs - now();
      if (left > 0 && slotRefused(assigns.map(a => entryFor(state, a)))) {
        log(`slot=${slot} refused for infrastructure reasons; waiting ${Math.round(left / 60000)} min before the next slot`);
        await sleep(left, halt.signal);
      }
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
  log(`summary planned=${s.planned} finished=${s.finished} closedWithClass=${s.closedWithClass} open=${s.open} ratio=${s.ratio.toFixed(3)} bar90=${s.barMet} classes=${JSON.stringify(s.byClass)} recoveries=${JSON.stringify(recoveryCounts(state))}`);
  return {exitCode: s.barMet ? 0 : 4, state};
}
export {assignmentKey};

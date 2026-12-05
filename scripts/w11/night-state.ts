import fs from 'node:fs';
import path from 'node:path';
import type {Measurement} from './night-guard.ts';
import {assignmentKey, type SlotAssignment} from './night-rotation.ts';

export type Outcome = 'finished' | 'failed' | 'blocked' | 'lost' | 'cancelled' | 'interrupted';
/** One finished job of a slot cell that was replaced by a retry (W11 self-heal). */
export type Attempt = {jobId?: string; startedAt?: string; endedAt?: string; outcome?: Outcome; class?: string; status?: string};
/**
 * A slot cell (slot x device). The top-level job fields always describe the LAST job; `retries` holds the job(s) it
 * replaced (at most one). `maxMinutes` is set on a retry (cut to the slot's remaining time).
 */
export type Entry = SlotAssignment & Attempt & {retries?: Attempt[]; maxMinutes?: number};
/** One self-heal action of the night runner: what was done, for which slot and device, and how it ended. */
export type Recovery = {at: string; slot: number; device: string | null; kind: 'retry' | 'device-wait' | 'load-wait'; result: string; detail?: string};
export type StateConfig = {hours: number; devices: string[]; roles: string[]; areas: string[]; buildJobId: string; buildSha256: string; slotMinutes: number; gapMinutes: number; hold: number; project: string};
export type GuardStop = {at: string; reason: string; first: Measurement; second?: Measurement; cancelled: string[]};
export type CampaignState = {
  version: 1; createdAt: string; config: StateConfig; plannedSlots: number;
  entries: Record<string, Entry>;
  stoppedByGuard?: GuardStop; guardStopHistory?: GuardStop[];
  lastGuard?: Measurement; finishedAt?: string;
  recoveries?: Recovery[];
};

export const plannedSlots = (hours: number, slotMinutes: number, gapMinutes: number) => Math.max(1, Math.floor((hours * 60) / (slotMinutes + gapMinutes)));

export function newState(config: StateConfig, now = new Date()): CampaignState {
  return {version: 1, createdAt: now.toISOString(), config, plannedSlots: plannedSlots(config.hours, config.slotMinutes, config.gapMinutes), entries: {}};
}

export function loadState(file: string): CampaignState | undefined {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (s?.version !== 1 || !s.entries || !s.config) throw Error('not a W11 night state file');
    return s;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw Error(`Cannot read state file ${file}: ${(e as Error).message}`);
  }
}

/** Atomic: write a sibling temp file, then rename, so a crash never leaves half a state file. */
export function saveState(file: string, state: CampaignState) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/** A resumed run must be the same campaign: same devices, roles, areas, build and timing. */
export function configMismatch(a: StateConfig, b: StateConfig): string[] {
  return (Object.keys(b) as (keyof StateConfig)[]).filter(k => k !== 'hours' && JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

export const entryFor = (state: CampaignState, a: SlotAssignment): Entry => (state.entries[assignmentKey(a.slot, a.device)] ??= {...a});
export const isClosed = (e: Entry) => e.outcome !== undefined;
export const slotClosed = (state: CampaignState, assigns: SlotAssignment[]) => assigns.every(a => state.entries[assignmentKey(a.slot, a.device)]?.outcome);

/** Class named from the job result: `details.errorClass` first, then a policy flag, else `<status>-unclassified` (not named). */
export function classify(job: any): {outcome: Outcome; class?: string; status: string} {
  const status = String(job?.status ?? 'unknown');
  if (status === 'passed') return {outcome: 'finished', status};
  const r = job?.result ?? {}, d = r.details ?? {};
  // W11 self-heal: the worker's own device-gone and lease-expiry markers name the class too.
  const named = [r.errorClass, d.errorClass, d.reason, d.code, d.policyBlocked ? 'policy-blocked' : undefined,
    d.recoverableDevice || d.interrupted ? 'device-offline' : undefined, d.localLeaseExpired ? 'worker-lost' : undefined].find(x => typeof x === 'string' && x.trim());
  if (status === 'interrupted') return {outcome: 'interrupted', class: 'interrupted', status};
  const outcome: Outcome = status === 'failed' ? 'failed' : status === 'blocked' ? 'blocked' : 'cancelled';
  return {outcome, class: named ? String(named).slice(0, 60) : status === 'cancelled' ? 'cancelled' : `${status}-unclassified`, status};
}

export type Summary = {planned: number; finished: number; closedWithClass: number; byClass: Record<string, number>; open: number; ratio: number; barMet: boolean};
export function summarize(state: CampaignState): Summary {
  const planned = state.plannedSlots * state.config.devices.length;
  const es = Object.values(state.entries);
  // Counts towards the bar: passed, failed (a finished run that found defects), blocked with a named class.
  // Does not count: lost, cancelled, interrupted, create-failed, guard-stop, any *-unclassified.
  const finished = es.filter(e => e.outcome === 'finished' || e.outcome === 'failed').length;
  const byClass: Record<string, number> = {};
  let named = 0;
  for (const e of es) {
    if (!e.outcome || e.outcome === 'finished') continue;
    const c = `${e.outcome}:${e.class ?? 'none'}`;
    byClass[c] = (byClass[c] ?? 0) + 1;
    if (e.outcome === 'blocked' && e.class && !e.class.endsWith('-unclassified') && e.class !== 'create-failed') named++;
  }
  const ratio = planned ? (finished + named) / planned : 0;
  return {planned, finished, closedWithClass: named, byClass, open: planned - es.filter(isClosed).length, ratio, barMet: ratio >= 0.9};
}

/** Infrastructure classes a night retries once in the same slot (W11 self-heal). `lost` and `interrupted` outcomes always qualify. */
export const RETRY_CLASSES = ['device-offline', 'worker-lost', 'build-missing', 'host-disk-low'] as const;
/** True when no cell of a slot ran a job: each ended `blocked` with an infrastructure class. */
export const slotRefused = (entries: {outcome?: string; class?: string}[]) =>
  entries.length > 0 && entries.every(e => e.outcome === 'blocked' && (RETRY_CLASSES as readonly string[]).includes(e.class ?? ''));
export const retryable = (e: Pick<Entry, 'outcome' | 'class'>) =>
  e.outcome === 'lost' || e.outcome === 'interrupted' ||
  ((e.outcome === 'failed' || e.outcome === 'blocked') && (RETRY_CLASSES as readonly string[]).includes(e.class ?? ''));

/** Recovery counts by `kind:result-word` (the first word of the result), for the exit summary. */
export function recoveryCounts(state: CampaignState): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of state.recoveries ?? []) { const k = `${r.kind}:${r.result.split(/[\s:]/, 1)[0]}`; out[k] = (out[k] ?? 0) + 1; }
  return out;
}

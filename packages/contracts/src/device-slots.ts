import {ENGINE_POLICY} from './engines.ts';
import {STAGING_CEILING, STAGING_FLEET_MAX_REQUESTS_PER_MINUTE} from './policy.ts';

/**
 * D-42: per-device job slots. One worker may hold one lease per device at the same time, so two device jobs on two
 * different devices run side by side (a two-user prompt run: user1 can call and user2 can answer live). Host-heavy jobs
 * (builds, SDKs, containers, source work: every heavy-lane job that is not a device job) still run alone. Two jobs never
 * share a device: the coordinator's exclusive `device:<id>` resource lease, plus the worker's own `busyDevices` list
 * (a device whose previous job is still tearing down is never handed to a second job).
 *
 * `TESTINGAGENT_DEVICE_JOB_CONCURRENCY` (default 1 = the old one-heavy-job-at-a-time loop, unchanged; mac-lab: 2).
 */
export const DEVICE_JOB_CONCURRENCY_ENV = 'TESTINGAGENT_DEVICE_JOB_CONCURRENCY';
export const MAX_DEVICE_JOB_CONCURRENCY = 4;

/** Device jobs the fleet may run at once on staging-live: 600 req/min fleet ÷ 120 req/min per device = 5 (CONTRACTS.md §4). */
export const STAGING_FLEET_DEVICE_SLOTS = Math.floor(STAGING_FLEET_MAX_REQUESTS_PER_MINUTE / STAGING_CEILING.maxRequestsPerMinute);

/** The setting: a whole number 1..4; unset, empty or invalid = 1 (fail safe to the old behaviour). */
export function parseDeviceJobConcurrency(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return 1;
  return Math.min(n, MAX_DEVICE_JOB_CONCURRENCY);
}

export type SlotJob = {engine: string; device_id?: string | null; input?: any};

/** A job that controls a device: a `device` class engine with an explicit device. */
export const isDeviceJob = (job: SlotJob): boolean =>
  (ENGINE_POLICY as Record<string, string>)[job.engine] === 'device' && typeof job.device_id === 'string' && job.device_id.length > 0;

/**
 * Every device a job touches: its anchor device plus, for `mobile-scenario`, each role's device. Fail closed: any
 * `deviceId` string in `input.devices` counts, valid or not, so a malformed input can only make a job wait longer.
 */
export function jobDeviceIds(job: SlotJob): string[] {
  const ids = new Set<string>();
  if (typeof job.device_id === 'string' && job.device_id) ids.add(job.device_id);
  const devices = job.engine === 'mobile-scenario' ? job.input?.devices : undefined;
  if (Array.isArray(devices)) for (const d of devices) if (typeof d?.deviceId === 'string' && d.deviceId) ids.add(d.deviceId);
  return [...ids];
}

/** What the worker's heavy lane currently holds (until the job's `execute` has fully returned, teardown included). */
export type HeldSlot = {jobId: string; device: boolean; deviceIds: string[]};
export type HeavyLeasePlan = {lease: false} | {lease: true; deviceOnly: boolean; busyDevices: string[]};

/**
 * The worker's next heavy-lane lease request (pure). Nothing held: any heavy job, exactly as before. Device jobs held and
 * a slot free: only another device job on a device not in use. A host-heavy job held, or every slot full: wait.
 */
export function nextHeavyLease(held: HeldSlot[], concurrency: number): HeavyLeasePlan {
  if (!held.length) return {lease: true, deviceOnly: false, busyDevices: []};
  if (held.length >= Math.max(1, concurrency) || held.some(h => !h.device)) return {lease: false};
  return {lease: true, deviceOnly: true, busyDevices: [...new Set(held.flatMap(h => h.deviceIds))].sort()};
}

export type SlotRequest = {deviceOnly?: boolean; busyDevices?: string[]};

/** The lease request's slot fields, sanitized (unknown shapes mean "no restriction", as from an older worker). */
export function parseSlotRequest(body: any): SlotRequest {
  const busy = Array.isArray(body?.busyDevices) ? body.busyDevices.filter((d: unknown) => typeof d === 'string' && d.length > 0 && d.length <= 200).slice(0, 16) : [];
  return {deviceOnly: body?.deviceOnly === true, busyDevices: busy};
}

/** May this job fill the requested slot? Device-only slots take only device jobs; a busy device is never shared. */
export function slotAllows(job: SlotJob, req: SlotRequest): boolean {
  if (req.deviceOnly && !isDeviceJob(job)) return false;
  const busy = new Set(req.busyDevices ?? []);
  return !jobDeviceIds(job).some(id => busy.has(id));
}

/**
 * Worker-side check of a leased job against what is running (an older coordinator ignores `deviceOnly`/`busyDevices`).
 * Returns the held jobs it must wait for before it may start: all of them for a host-heavy job, the ones sharing a device
 * for a device job. Empty = start now.
 */
export function mustWaitFor(job: SlotJob, held: HeldSlot[]): string[] {
  if (!isDeviceJob(job)) return held.map(h => h.jobId);
  const mine = new Set(jobDeviceIds(job));
  return held.filter(h => !h.device || h.deviceIds.some(id => mine.has(id))).map(h => h.jobId);
}

/** Fleet staging cap: may a staging device job using `jobDevices` start while `runningDevices` are in use on staging? */
export function stagingFleetAllows(runningDevices: string[], jobDevices: string[], slots = STAGING_FLEET_DEVICE_SLOTS): boolean {
  const used = new Set(runningDevices);
  for (const d of jobDevices) used.add(d);
  return used.size <= slots;
}

/**
 * D-42 two-user prompt runs: do the run's device jobs run side by side? Yes when every worker holding some of the
 * devices has at least as many device slots as devices it holds (devices on different workers always run side by side).
 */
export function promptRunConcurrent(devices: {worker: string | null; slots?: number | null}[]): boolean {
  if (devices.length < 2) return false;
  const per = new Map<string, {count: number; slots: number}>();
  devices.forEach(d => {
    const key = d.worker ?? '?';
    const slots = Number.isInteger(d.slots) && (d.slots as number) > 0 ? Math.min(d.slots as number, MAX_DEVICE_JOB_CONCURRENCY) : 1;
    const cur = per.get(key) ?? {count: 0, slots};
    per.set(key, {count: cur.count + 1, slots: Math.min(cur.slots, slots)});
  });
  return [...per.values()].every(w => w.count <= w.slots);
}

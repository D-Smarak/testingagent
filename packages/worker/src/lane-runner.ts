import {laneAdmissionMiB, type Lane} from '../../contracts/src/index.ts';

/**
 * One worker lane: lease → execute, with up to `capacity` jobs of this lane running at once. Heavy lanes run with
 * capacity 1 (the pre-concurrency loop exactly: lease, run to completion, lease again); a light lane may run more.
 *
 * Only this loop starts jobs in its lane and it sends one lease request at a time, so the memory admission measured
 * right before a lease request (`laneAdmissionMiB` with the number of jobs running in the lane at that moment) can only
 * become more conservative while the request is in flight: running jobs may finish, none can start.
 */
export type LaneDeps = {
  capacity: number;
  minMiB: Record<Lane, number>;
  /** `poll`: M8 loop (2 s sleep after an empty lease). `longpoll`: the lease request itself waits on the coordinator. */
  dispatch: 'poll' | 'longpoll';
  stopping: () => boolean;
  flush: () => Promise<void>;
  availableMiB: () => number;
  lease: (lane: Lane) => Promise<{job: any}>;
  execute: (job: any, leaseSentAt: number, lane: Lane) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
};

const defaultSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export async function runLane(lane: Lane, deps: LaneDeps) {
  if (!Number.isInteger(deps.capacity) || deps.capacity < 1) throw Error('Lane capacity must be a positive integer');
  if (lane === 'heavy' && deps.capacity !== 1) throw Error('The heavy lane runs exactly one job at a time');
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => performance.now());
  const log = deps.log ?? ((m: string) => console.error(new Date().toISOString(), m));
  const running = new Set<Promise<void>>();
  /** Sleep, but wake as soon as a running job of this lane finishes (memory and a slot free up then). */
  const pause = (ms: number) => Promise.race([sleep(ms), ...running]);
  let admissionLogged = false;
  while (!deps.stopping()) {
    try {
      if (running.size >= deps.capacity) {
        await Promise.race(running);
        continue;
      }
      await deps.flush();
      const availableMiB = deps.availableMiB();
      const required = laneAdmissionMiB(lane, running.size, deps.minMiB);
      if (availableMiB < required) {
        if (!admissionLogged) log(`Lane ${lane}: ${Math.round(availableMiB)} MiB available < ${required} MiB for job ${running.size + 1}; postponing new jobs`);
        admissionLogged = true;
        await pause(15000);
        continue;
      }
      admissionLogged = false;
      const sentAt = now();
      const {job} = await deps.lease(lane);
      if (!job) {
        if (deps.dispatch === 'poll') await pause(2000);
        continue;
      }
      const p: Promise<void> = deps.execute(job, sentAt, lane)
        .catch(e => { log(`Worker ${lane} lane job ${String(job?.id).slice(0, 36)} error: ${String((e as any)?.message ?? e).slice(0, 200)}`); })
        .finally(() => { running.delete(p); });
      running.add(p);
    } catch (e) {
      if (deps.stopping()) break;
      log(`Worker ${lane} lane reconnect: ${String((e as any)?.cause ?? e).slice(0, 200)}`);
      await pause(5000);
    }
  }
  // Stopping: running jobs were aborted by the signal handler; wait for them to report their (blocked) results.
  await Promise.allSettled([...running]);
}

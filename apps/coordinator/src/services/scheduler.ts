import crypto from 'node:crypto';
import type pg from 'pg';
import {ENGINE_POLICY, calendarSchema, nextCalendarRun, scheduleSchema, type Schedule} from '../../../../packages/contracts/src/index.ts';
import {setting} from '../db/settings.ts';
import {audit} from './audit.ts';
import {isDeviceEngine} from './devices.ts';
import {createJob} from './job-create.ts';

/**
 * 24/7 coverage-guided scheduler (A5). A tick runs every 30 s under an advisory lock (one coordinator schedules at a
 * time) and is a no-op unless `settings.scheduler.enabled`. Each due schedule gets one deterministic slot
 * (`floor(now / interval)`), recorded in schedule_runs with a unique key, so restarts and concurrent ticks can never
 * enqueue a slot twice. Breakers keep the system from spinning: a down target skips its environment's slots, an
 * unavailable model pool defers model-driven jobs while deterministic jobs continue, and a missing device skips
 * device jobs instead of failing them.
 */
type Q = pg.Pool | pg.PoolClient;
const LOCK = 79183644;
const TERMINAL = ['passed', 'failed', 'blocked', 'cancelled', 'interrupted'];

/** Jobs that call the model gateway (deferred while the `models` breaker is open). */
export function usesModels(job: {engine: string; input?: any}) {
  return (ENGINE_POLICY as Record<string, string>)[job.engine] === 'model' || job.engine === 'artemis' || job.engine === 'repair' || (job.engine === 'web' && job.input?.mode === 'explore' && job.input?.useModel !== false);
}

/** Upsert the manifest's schedules for a project; schedules no longer declared are disabled (history kept). */
export async function syncSchedules(db: Q, projectId: string, config: any) {
  const declared: Schedule[] = (config?.schedules ?? []).map((s: unknown) => scheduleSchema.parse(s));
  const envs = new Map((await db.query('SELECT id,name FROM environments WHERE project_id=$1', [projectId])).rows.map(r => [r.name, r.id]));
  for (const s of declared)
    await db.query(
      `INSERT INTO schedules(id,project_id,environment_id,name,cadence,interval_seconds,jitter_seconds,spec,enabled,declared,next_run_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,true,now())
       ON CONFLICT(project_id,name) DO UPDATE SET environment_id=excluded.environment_id,cadence=excluded.cadence,interval_seconds=excluded.interval_seconds,
         jitter_seconds=excluded.jitter_seconds,spec=excluded.spec,declared=true,
         enabled=CASE WHEN schedules.declared THEN schedules.enabled ELSE excluded.enabled END,updated_at=now()`,
      [crypto.randomUUID(), projectId, envs.get(s.environment) ?? null, s.name, s.cadence, s.intervalMinutes * 60, s.jitterSeconds, s, s.enabled],
    );
  // Dashboard-created schedules are not in the manifest and are never touched by a sync.
  await db.query("UPDATE schedules SET declared=false,enabled=false,updated_at=now() WHERE project_id=$1 AND source='manifest' AND NOT (name = ANY($2::text[]))", [projectId, declared.map(s => s.name)]);
  return declared.length;
}

/** Rotate actual navigation attempts too. A redirect emits no page coverage and would otherwise win every slot. */
export async function coverageRoutes(db: Q, projectId: string, environmentId: string | null, seeds: string[], n: number, targetId?: string) {
  const {rows} = await db.query(`WITH attempted AS (
    SELECT location,last_visited_at AS seen FROM screen_coverage
    WHERE project_id=$1 AND environment_id IS NOT DISTINCT FROM $2 AND surface='web' AND location=ANY($3::text[])
    UNION ALL
    SELECT a.details#>>'{probe,location}',a.recorded_at FROM job_assertions a JOIN jobs j ON j.id=a.job_id
    WHERE j.project_id=$1 AND j.environment_id IS NOT DISTINCT FROM $2
      AND j.engine='web' AND ($4::text IS NULL OR j.target_id=$4)
      AND a.status='failed' AND a.details#>>'{probe,surface}'='web'
      AND a.details#>>'{probe,defectClass}'='auth-redirect' AND a.details#>>'{probe,location}'=ANY($3::text[])
  ) SELECT location,max(seen) AS at FROM attempted GROUP BY location`, [projectId, environmentId, seeds, targetId ?? null]);
  const lastAttempt = new Map(rows.map(r => [r.location, new Date(r.at).getTime()]));
  return [...seeds].sort((a, b) => (lastAttempt.get(a) ?? 0) - (lastAttempt.get(b) ?? 0) || a.localeCompare(b)).slice(0, n);
}

/** A connected device of the requested kind holding a grant for the package (emulators must be TestingAgent-owned ta-* AVDs). */
async function pickDevice(db: Q, packageName: string, kind: 'physical' | 'emulator' | 'any' = 'any') {
  return (await db.query(
    `SELECT d.id FROM devices d JOIN device_package_grants g ON g.device_id=d.id AND g.package_name=$1
     WHERE d.info->>'status'='connected' AND d.last_seen > now() - interval '60 seconds' AND ($2='any' OR d.kind=$2)
       AND (d.kind <> 'emulator' OR d.avd_name LIKE 'ta-%')
       AND NOT EXISTS (SELECT 1 FROM resource_leases r WHERE r.name='device:'||d.id)
     ORDER BY d.kind='physical' DESC, d.id LIMIT 1`, [packageName, kind])).rows[0]?.id as string | undefined;
}

async function breakerOpen(db: Q, key: string) {
  const b = (await db.query("SELECT next_probe_at FROM circuit_breakers WHERE key=$1 AND state='open' AND next_probe_at > now()", [key])).rows[0];
  return b ? new Date(b.next_probe_at) : undefined;
}

/** Latest passed debug flutter-build or verified uploaded build (apk-import) of the project (for `buildJobId: "latest"`). */
async function latestBuild(db: Q, projectId: string) {
  const r = (await db.query("SELECT id, result->'details'->>'sha256' AS sha FROM jobs WHERE project_id=$1 AND engine IN ('flutter-build','apk-import') AND status='passed' AND result->'details'->>'sha256' IS NOT NULL AND COALESCE(result->'details'->>'mode','debug') IN ('debug','uploaded') ORDER BY created_at DESC LIMIT 1", [projectId])).rows[0];
  return r ? {buildJobId: r.id as string, buildSha256: r.sha as string} : undefined;
}

/** Close finished schedule runs; blocked runs count toward the schedule's backoff, product outcomes reset it. */
async function settleRuns(db: Q) {
  const open = (await db.query("SELECT r.id, r.schedule_id, r.job_ids FROM schedule_runs r WHERE r.status='enqueued'")).rows;
  let settled = 0;
  for (const run of open) {
    const jobs = (await db.query('SELECT status FROM jobs WHERE id=ANY($1::uuid[])', [run.job_ids])).rows;
    if (jobs.length < run.job_ids.length || jobs.some(j => !TERMINAL.includes(j.status))) continue;
    const status = jobs.some(j => j.status === 'failed') ? 'failed' : jobs.every(j => j.status === 'passed') ? 'passed' : 'blocked';
    await db.query('UPDATE schedule_runs SET status=$2,finished_at=now() WHERE id=$1', [run.id, status]);
    await db.query(`UPDATE schedules SET consecutive_failures=CASE WHEN $2='blocked' THEN consecutive_failures+1 ELSE 0 END,
      backoff_until=CASE WHEN $2='blocked' AND consecutive_failures+1>=3 THEN now()+make_interval(mins => LEAST(60, power(2, consecutive_failures-1)::int)) ELSE NULL END, updated_at=now() WHERE id=$1`,
      [run.schedule_id, status]);
    settled++;
  }
  return settled;
}

export type TickResult = {ran: boolean; settled: number; slots: {schedule: string; slot: string; status: string; reason?: string; jobs: number}[]};

export async function tick(pool: pg.Pool, opts: {now?: number; random?: () => number; force?: string} = {}): Promise<TickResult> {
  const result: TickResult = {ran: false, settled: 0, slots: []};
  const client = await pool.connect();
  try {
    if (!(await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK])).rows[0].ok) return result;
    try {
      const enabled = (await setting('scheduler', client))?.enabled === true;
      result.settled = await settleRuns(client);
      if (!enabled && !opts.force) return result;
      result.ran = true;
      const now = opts.now ?? Date.now();
      const random = opts.random ?? Math.random;
      const due = opts.force
        ? (await client.query('SELECT s.*, p.config AS project_config FROM schedules s JOIN projects p ON p.id=s.project_id WHERE s.id=$1', [opts.force])).rows
        : (await client.query(`SELECT s.*, p.config AS project_config FROM schedules s JOIN projects p ON p.id=s.project_id
            WHERE s.enabled AND s.next_run_at <= to_timestamp($1/1000.0) AND (s.backoff_until IS NULL OR s.backoff_until <= to_timestamp($1/1000.0)) ORDER BY s.next_run_at LIMIT 20`, [now])).rows;
      for (const s of due) result.slots.push(await runSlot(client, s, now, random, !!opts.force));
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK]);
    }
  } finally {
    client.release();
  }
  return result;
}

async function runSlot(db: Q, s: any, now: number, random: () => number, forced: boolean) {
  const spec = scheduleSchema.parse(s.spec);
  const interval = s.interval_seconds * 1000;
  // Calendar schedules (dashboard) run at wall-clock times in their timezone; the due time itself is the slot key.
  const calendar = s.calendar ? calendarSchema.parse(s.calendar) : undefined;
  const slot = new Date(forced ? now : calendar ? new Date(s.next_run_at).getTime() : Math.floor(now / interval) * interval);
  const next = new Date(calendar ? nextCalendarRun(calendar, now) : Math.floor(now / interval) * interval + interval + Math.floor(random() * s.jitter_seconds * 1000));
  await db.query('UPDATE schedules SET next_run_at=$2,last_run_at=$3,updated_at=now() WHERE id=$1', [s.id, next, new Date(now)]);
  const runId = crypto.randomUUID();
  const inserted = await db.query("INSERT INTO schedule_runs(id,schedule_id,slot_at,status) VALUES($1,$2,$3,'skipped') ON CONFLICT(schedule_id,slot_at) DO NOTHING RETURNING id", [runId, s.id, slot]);
  const out = {schedule: s.name, slot: slot.toISOString(), status: 'duplicate', jobs: 0} as {schedule: string; slot: string; status: string; reason?: string; jobs: number};
  if (!inserted.rowCount) return out;
  const finish = async (status: string, reason: string | undefined, jobIds: string[] = []) => {
    await db.query('UPDATE schedule_runs SET status=$2,reason=$3,job_ids=$4 WHERE id=$1', [runId, status, reason?.slice(0, 500) ?? null, jobIds]);
    return {...out, status, reason, jobs: jobIds.length};
  };
  const active = (await db.query("SELECT 1 FROM schedule_runs WHERE schedule_id=$1 AND status='enqueued' AND id<>$2", [s.id, runId])).rowCount;
  if (active) return finish('skipped', 'previous run still active');
  if (s.environment_id) {
    const down = await breakerOpen(db, 'target:' + s.environment_id);
    if (down) return finish('skipped', `target down; breaker open until ${down.toISOString()}`);
  }
  const modelsDown = await breakerOpen(db, 'models');
  const target = (id?: string) => (s.project_config?.targets ?? []).find((t: any) => t.id === id);
  const jobIds: string[] = [], reasons: string[] = [];
  for (const [i, j] of spec.jobs.entries()) {
    if (modelsDown && usesModels(j)) {
      reasons.push(`${j.engine}: model breaker open until ${modelsDown.toISOString()}`);
      continue;
    }
    const input: Record<string, unknown> = {...j.input, scheduled: {schedule: s.name, cadence: spec.cadence, slot: slot.toISOString()}};
    if (j.input.buildJobId === 'latest') {
      const build = await latestBuild(db, s.project_id);
      if (!build) {
        reasons.push(`${j.engine}: no passed local build yet`);
        continue;
      }
      Object.assign(input, build);
    }
    if (j.engine === 'web' && j.coverageRoutes) {
      const seeds: string[] = target(j.target)?.routeSeeds ?? [];
      if (seeds.length) input.routes = await coverageRoutes(db, s.project_id, s.environment_id, seeds, j.coverageRoutes, j.target);
    }
    let deviceId: string | undefined;
    if (isDeviceEngine(j.engine)) {
      deviceId = j.packageName ? await pickDevice(db, j.packageName, j.device) : undefined;
      if (!deviceId) {
        reasons.push(`${j.engine}: no connected ${j.device ?? 'any'} device with a grant for ${j.packageName ?? 'the package'}`);
        continue;
      }
    }
    try {
      const r = await createJob(db, {projectId: s.project_id, engine: j.engine, environment: spec.environment, targetId: j.target, scenarioId: j.scenario, deviceId, packageName: j.packageName, input,
        maxAttempts: 1, idempotencyKey: `schedule:${s.id}:${slot.toISOString()}:${i}`}, 'scheduler', {scheduleRunId: runId});
      if (r.denied) reasons.push(`${j.engine}: policy denied (${r.denied.code})`);
      else if (r.job) jobIds.push(r.job.id);
    } catch (e: any) {
      reasons.push(`${j.engine}: ${String(e?.message ?? e).slice(0, 160)}`);
    }
  }
  if (reasons.length) await audit(db, 'scheduler', 'schedule.partial', s.name, {slot: slot.toISOString(), reasons});
  return finish(jobIds.length ? 'enqueued' : 'skipped', reasons.join('; ') || undefined, jobIds);
}

/** Target availability from a job result: a worker-side precheck that found the target down opens the environment's breaker. */
export async function recordTargetHealth(db: Q, environmentId: string | null, down: boolean, detail?: string) {
  if (!environmentId) return;
  const key = 'target:' + environmentId;
  if (!down) {
    await db.query("UPDATE circuit_breakers SET state='closed',failures=0,next_probe_at=NULL,updated_at=now() WHERE key=$1 AND state<>'closed'", [key]);
    return;
  }
  // Exponential backoff 1, 2, 4 … 60 minutes while the target stays down.
  await db.query(`INSERT INTO circuit_breakers(key,state,failures,opened_at,next_probe_at,last_error) VALUES($1,'open',1,now(),now()+interval '1 minute',$2)
    ON CONFLICT(key) DO UPDATE SET state='open',failures=circuit_breakers.failures+1,opened_at=COALESCE(circuit_breakers.opened_at,now()),
      next_probe_at=now()+make_interval(mins => LEAST(60, power(2, circuit_breakers.failures)::int)),last_error=excluded.last_error,updated_at=now()`, [key, (detail ?? 'target down').slice(0, 300)]);
}

export function startScheduler(pool: pg.Pool, log: (m: string) => void, intervalMs = Number(process.env.SCHEDULER_TICK_MS || 30_000)) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const r = await tick(pool);
      for (const slot of r.slots) if (slot.status !== 'duplicate') log(`schedule ${slot.schedule} slot ${slot.slot}: ${slot.status}${slot.reason ? ' (' + slot.reason + ')' : ''}`);
    } catch (e) {
      log('scheduler tick failed: ' + String((e as Error).message).slice(0, 200));
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

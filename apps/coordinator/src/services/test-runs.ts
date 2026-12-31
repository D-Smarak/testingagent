import crypto from 'node:crypto';
import type pg from 'pg';
import {
  DEFAULT_SECONDS, FALLBACK_SECONDS, assertionSchema, changePlan, compareVersions, failedTestAssertions, findTestType, groupRunFindings, inLearnedOrder, nextComparisonJobs, planTests, targetKindOf, testRunRequestSchema, testRunResult, typeOutcome, unansweredRunTests,
  type Assertion, type ComparedJob, type Engine, type EstimatedTest, type FailedTest, type PastJob, type PlannedTest, type RunFindingIncident, type RunFindingJob, type TestPlan, type TestRunFindings, type TestRunItem, type TestRunRequest, type TestRunView,
} from '../../../../packages/contracts/src/index.ts';
import {isTerminalJob} from '../../../../packages/contracts/src/campaigns.ts';
import {redact} from '../config.ts';
import {setting} from '../db/settings.ts';
import {transaction} from '../auth/guards.ts';
import {audit} from './audit.ts';
import type {BusEvent, EventBus} from './event-bus.ts';
import {createJob} from './job-create.ts';
import {fingerprintFor, probeKeyFor} from './incidents.ts';
import {decideJob, jobDataClass, resolveEnvironment, type ResolvedEnvironment} from './policy.ts';
import {resolveProject} from './qa-platform.ts';
import {explainQueuedJob} from './routing.ts';
import {usesModels} from './scheduler.ts';

/**
 * Test runs: the one place that turns a request into a plan and a plan into jobs. Every entry point uses it. Jobs run
 * one at a time in the planned order, each created by `createJob` with today's policy. All progress is in the
 * database, so a run goes on after a coordinator or worker restart; the unique key per item and attempt prevents
 * doubles.
 */
type Q = pg.Pool | pg.PoolClient;
const fail = (statusCode: number, message: string) => Object.assign(Error(message), {statusCode});

const parseAssertions = (raw: unknown): Assertion[] => {
  const r = assertionSchema.array().safeParse(raw ?? []);
  return r.success ? r.data : [];
};
const outcomeOf = (j: {test_type: string; status: string; assertions: unknown; summary: string | null; truncated: boolean | null}) =>
  typeOutcome(j.test_type, {status: j.status, assertions: parseAssertions(j.assertions), summary: j.summary, truncated: j.truncated === true});
const OUTCOME_COLUMNS = "j.status, j.result->'assertions' AS assertions, j.result->>'summary' AS summary, j.result#>'{details,matrix,truncated}'='true'::jsonb AS truncated";
/** What job creation adds to the input by itself; it adds today's version again. */
const ADDED_INPUT = ['teamKnowledge', 'featureBrief', 'scheduled', 'secrets', 'sessionSecrets', 'resourceLeases', 'appVersion'];

/** What did not pass: the items of one run, or the newest finished job of every type and target of the project. */
async function failedTests(db: Q, projectId: string, runId?: string): Promise<FailedTest[]> {
  if (runId) {
    if (!(await db.query('SELECT 1 FROM test_runs WHERE id=$1 AND project_id=$2', [runId, projectId])).rowCount) throw fail(404, 'Unknown test run of this project');
    return (await db.query(
      `SELECT test_type AS "testType", environment, target_id AS "targetId", status, input FROM test_run_items
       WHERE run_id=$1 AND status IN ('failed','blocked','interrupted') AND side IS DISTINCT FROM 'base' AND round=1 ORDER BY position`, [runId])).rows;
  }
  const rows = (await db.query(
    `SELECT DISTINCT ON (j.test_type, j.environment_id, j.target_id, j.input->'only') j.test_type, j.target_id, j.created_at, e.name AS environment, j.input, ${OUTCOME_COLUMNS}
     FROM jobs j LEFT JOIN environments e ON e.id=j.environment_id
     WHERE j.project_id=$1 AND j.test_type IS NOT NULL AND NOT j.input ? 'appVersion' AND j.status IN ('passed','failed','blocked','interrupted')
     ORDER BY j.test_type, j.environment_id, j.target_id, j.input->'only', j.created_at DESC`, [projectId])).rows;
  // A type that reads the whole project has one answer, the newest, even if an older job named a target.
  const newest = new Map<string, any>();
  for (const r of rows.sort((a, b) => b.created_at - a.created_at)) {
    // A pass of chosen requirements settles only an older run of the same ones, not the whole type.
    if (r.input?.only && outcomeOf(r).status === 'passed') continue;
    const runner = findTestType(r.test_type)?.runner;
    if (runner && targetKindOf(runner.engine) === 'project') r.target_id = null;
    const key = JSON.stringify([r.test_type, r.environment, r.target_id]);
    if (!newest.has(key)) newest.set(key, r);
  }
  return [...newest.values()].map(r => ({testType: r.test_type, environment: r.environment, targetId: r.target_id, status: outcomeOf(r).status, input: Object.fromEntries(Object.entries(r.input ?? {}).filter(([k]) => !ADDED_INPUT.includes(k)))})).filter(r => r.status !== 'passed');
}

const middle = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
/** Time and model cost of the last finished jobs of each type: same target first, then the project, then any project. */
async function estimates(db: Q, projectId: string, items: PlannedTest[]): Promise<EstimatedTest[]> {
  const types = [...new Set(items.filter(i => i.action === 'run').map(i => i.testType))];
  const rows = (await db.query(
    `SELECT test_type, target_id, own, seconds, usd FROM (
       SELECT j.test_type, j.target_id, j.project_id=$1 AS own,
              EXTRACT(epoch FROM j.updated_at-(SELECT max(e.created_at) FROM job_events e WHERE e.job_id=j.id AND e.kind='leased'))::float AS seconds,
              (SELECT COALESCE(sum(COALESCE(u.actual_usd,u.reserved_usd)),0) FROM model_usage u WHERE u.job_id=j.id)::float AS usd,
              row_number() OVER (PARTITION BY j.test_type, j.project_id, j.target_id ORDER BY j.created_at DESC) AS nth
       FROM jobs j WHERE j.test_type=ANY($2) AND j.status IN ('passed','failed') AND NOT j.input ? 'only') recent
     WHERE nth<=5 AND seconds IS NOT NULL`, [projectId, types])).rows as {test_type: string; target_id: string | null; own: boolean; seconds: number; usd: number}[];
  const freeOnly = (await setting('budget', db))?.freeOnly === true;
  return items.map(i => {
    if (i.action === 'skip') return {...i, seconds: 0, secondsFrom: 'default', costUsd: 0};
    const all = rows.filter(r => r.test_type === i.testType), own = all.filter(r => r.own), exact = own.filter(r => r.target_id === i.targetId);
    const past = exact.length ? exact : own.length ? own : all;
    return {
      ...i,
      seconds: Math.max(1, Math.round(past.length ? middle(past.map(r => r.seconds)) : DEFAULT_SECONDS[i.engine as Engine] ?? FALLBACK_SECONDS)),
      secondsFrom: own.length ? 'project' : all.length ? 'other projects' : 'default',
      costUsd: freeOnly || !usesModels({engine: i.engine!, input: i.input}) ? 0 : past.length ? middle(past.map(r => r.usd)) : null,
    };
  });
}

/** The jobs of the project that ended by themselves, oldest first, with what each one found. Runs of chosen requirements and of an older version say nothing about the whole type. */
async function pastJobs(db: Q, projectId: string): Promise<PastJob[]> {
  return (await db.query(
    `SELECT * FROM (
       SELECT j.test_type AS "testType", j.target_id AS "targetId", j.created_at,
              COALESCE((SELECT jsonb_agg(DISTINCT jsonb_build_object('id', i.id, 'dismissed', i.status='dismissed'))
                        FROM incident_occurrences o JOIN incidents i ON i.id=o.incident_id WHERE o.job_id=j.id), '[]') AS findings
       FROM jobs j WHERE j.project_id=$1 AND j.test_type IS NOT NULL AND j.status IN ('passed','failed') AND NOT j.input ?| ARRAY['only','appVersion']
       ORDER BY j.created_at DESC LIMIT 2000) recent ORDER BY created_at`, [projectId])).rows;
}

/** Without a connected worker nothing is known; with one, a job that none of them can take would hold up the run for ever. */
async function engineGaps(db: Q): Promise<(engine: string) => boolean> {
  const workers = (await db.query("SELECT capabilities->'engines' AS engines FROM workers WHERE NOT revoked AND last_seen>now()-interval '90 seconds'")).rows;
  return engine => workers.length > 0 && workers.every(w => Array.isArray(w.engines) && !w.engines.includes(engine));
}

async function plan(db: Q, project: any, request: TestRunRequest): Promise<TestPlan> {
  const config = project.config ?? {};
  if (config.schemaVersion !== 2) throw fail(400, 'Test runs need a project with schemaVersion 2');
  const failed = request.select.mode === 'failed' ? await failedTests(db, project.id, request.select.runId) : [];
  const planned = planTests({environments: config.environments ?? [], targets: config.targets ?? [], repos: config.repos?.length ?? 0, notApplicable: config.notApplicableTestTypes ?? {}}, request, failed);
  // The same decision as at job creation, so the plan says beforehand what policy refuses.
  const environments = new Map<string, ResolvedEnvironment>();
  const noWorkerFor = await engineGaps(db);
  for (const item of planned) {
    if (item.action === 'skip') continue;
    if (noWorkerFor(item.engine!)) {
      Object.assign(item, {action: 'skip', reason: `No connected worker can run ${item.engine}`});
      continue;
    }
    let env = environments.get(item.environment!);
    if (!env) environments.set(item.environment!, env = await resolveEnvironment(db, project, item.environment!));
    const decision = await decideJob(db, env, item.engine!, project, item.input, await jobDataClass(db, env, project.id, item.input));
    if (!decision.allowed) Object.assign(item, {action: 'skip', reason: `Not permitted: ${decision.reason}`});
  }
  // What runs comes first, so the numbers of a plan and of its run are 1, 2, 3.
  const {select} = request, timed = await estimates(db, project.id, planned);
  const all = select.mode === 'next' ? inLearnedOrder(timed, await pastJobs(db, project.id), {minutes: select.minutes, files: select.files, targets: config.targets}) : timed;
  const files = 'files' in select ? select.files : undefined, run = all.filter(i => i.action === 'run');
  const items = [...run, ...all.filter(i => i.action === 'skip')];
  return {project: project.name, mode: request.select.mode, ...(files ? {change: changePlan({...select, files}, config.targets ?? [])} : {}), items, totals: {
    run: run.length, skip: items.length - run.length, seconds: run.reduce((n, i) => n + i.seconds, 0),
    costUsd: run.reduce((n, i) => n + (i.costUsd ?? 0), 0), costUnknown: run.filter(i => i.costUsd === null).length,
  }};
}

/** The dry run: the plan, its order, time and cost. Changes nothing. */
export async function planTestRun(db: Q, body: unknown): Promise<TestPlan> {
  const request = testRunRequestSchema.parse(body);
  return plan(db, await resolveProject(db, request.project), request);
}

const alreadyActive = (e: any) => e?.code === '23505' && e?.constraint === 'test_runs_one_active' ? fail(409, 'A test run is already active on this project; wait for it or stop it') : e;

export async function startTestRun(pool: pg.Pool, body: unknown, actor: string): Promise<TestRunView> {
  const request = testRunRequestSchema.parse(body);
  const project = await resolveProject(pool, request.project);
  const {items, totals, mode} = await plan(pool, project, request);
  if (!totals.run) throw fail(400, items.length ? `Nothing in this plan can run. ${items[0].name}: ${items[0].reason}` : mode === 'failed' ? 'Nothing to repeat: no test failed' : 'Nothing to test: the change affects no test type');
  const id = crypto.randomUUID();
  await transaction(pool, async c => {
    await c.query('INSERT INTO test_runs(id,project_id,mode,request,created_by) VALUES($1,$2,$3,$4,$5)', [id, project.id, mode, request, actor]);
    for (const [position, i] of items.entries())
      await c.query('INSERT INTO test_run_items(run_id,position,test_type,environment,target_id,input,reason,estimate_seconds,status,side,pair) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$2)',
        [id, position + 1, i.testType, i.environment, i.targetId, i.input, i.reason, i.seconds, i.action === 'run' ? 'pending' : 'skipped', request.compare && i.action === 'run' ? 'head' : null]);
    await audit(c, actor, 'test-run.start', id, {project: project.name, mode, run: totals.run, skip: totals.skip});
  }).catch(e => { throw alreadyActive(e); });
  await advanceTestRun(pool, id);
  return getTestRun(pool, id);
}

/** Records the finished job of a run, then starts the next one, or closes the run. Safe to call at any time. */
export async function advanceTestRun(pool: pg.Pool, runId: string): Promise<void> {
  await transaction(pool, async c => {
    const run = (await c.query("SELECT * FROM test_runs WHERE id=$1 AND status='running' FOR UPDATE", [runId])).rows[0];
    if (!run) return;
    if (await settleItem(c, runId)) return;
    for (;;) {
      const item = (await c.query("SELECT * FROM test_run_items WHERE run_id=$1 AND status='pending' ORDER BY position LIMIT 1", [runId])).rows[0];
      if (!item) {
        if (run.request.compare && await addComparisonJobs(c, runId, run.request.compare)) continue;
        break;
      }
      const set = (status: string, jobId: string | null, note: string | null) =>
        c.query('UPDATE test_run_items SET status=$3,job_id=$4,note=$5,findings=0 WHERE run_id=$1 AND position=$2', [runId, item.position, status, jobId, note]);
      const engine = findTestType(item.test_type)?.runner?.engine;
      if (engine && (await engineGaps(c))(engine)) {
        await set('blocked', null, `No connected worker can run ${engine}`);
        continue;
      }
      await c.query('SAVEPOINT item');
      try {
        const r = await createJob(c, {projectId: run.project_id, testType: item.test_type, environment: item.environment ?? undefined, targetId: item.target_id ?? undefined,
          input: item.side && run.request.compare?.[item.side] ? {...item.input, appVersion: run.request.compare[item.side]} : item.input,
          idempotencyKey: `test-run:${runId}:${item.position}:${item.attempt}`}, run.created_by);
        if (r.job) {
          await set('running', r.job.id, null);
          return;
        }
        await set('blocked', null, `Not permitted: ${r.denied!.error}`);
      } catch (e) {
        await c.query('ROLLBACK TO SAVEPOINT item');
        await set('blocked', null, redact(String((e as Error).message)).slice(0, 500));
      }
    }
    const items = (await c.query('SELECT status FROM test_run_items WHERE run_id=$1', [runId])).rows;
    const comparison = run.request.compare ? compareVersions(await comparedJobs(c, runId)) : null;
    await c.query("UPDATE test_runs SET status='finished',result=$2,comparison=$3,finished_at=now() WHERE id=$1", [runId, testRunResult(run.mode, items, comparison), comparison]);
  });
}

async function comparedJobs(c: pg.PoolClient, runId: string): Promise<ComparedJob[]> {
  const rows = (await c.query(
    `SELECT i.pair, i.side, i.round, i.test_type, i.target_id, i.job_id, ${OUTCOME_COLUMNS}
     FROM test_run_items i LEFT JOIN jobs j ON j.id=i.job_id WHERE i.run_id=$1 AND i.side IS NOT NULL ORDER BY i.position`, [runId])).rows;
  return rows.map(r => ({pair: r.pair, side: r.side, round: r.round, testType: r.test_type, targetId: r.target_id, jobId: r.job_id,
    ended: r.status === 'passed' || r.status === 'failed', truncated: r.truncated === true, assertions: parseAssertions(r.assertions)}));
}

/** Adds the jobs the comparison with the version before still needs. False when it needs none. */
async function addComparisonJobs(c: pg.PoolClient, runId: string, compare: NonNullable<TestRunRequest['compare']>): Promise<boolean> {
  const next = nextComparisonJobs(await comparedJobs(c, runId));
  for (const {pair, side, round} of next)
    await c.query(
      `INSERT INTO test_run_items(run_id,position,test_type,environment,target_id,input,reason,estimate_seconds,status,side,round,pair)
       SELECT run_id,(SELECT max(position)+1 FROM test_run_items WHERE run_id=$1),test_type,COALESCE($3,environment),target_id,input,$4,estimate_seconds,'pending',$5,$6,pair
       FROM test_run_items WHERE run_id=$1 AND position=$2`,
      [runId, pair, side === 'base' && 'environment' in compare ? compare.environment : null,
        round > 1 ? 'Once more, to be sure what is new' : 'The version before the change, to tell new findings from old ones', side, round]);
  return next.length > 0;
}

/** Copies the outcome of the current job to its item. True while that job is still going. */
async function settleItem(c: pg.PoolClient, runId: string): Promise<boolean> {
  const item = (await c.query(
    `SELECT i.position, i.test_type, ${OUTCOME_COLUMNS},
            j.status='blocked' AND j.result#>'{details,evidencePending}'='true'::jsonb AND j.updated_at>now()-interval '10 minutes' AS uploading
     FROM test_run_items i JOIN jobs j ON j.id=i.job_id WHERE i.run_id=$1 AND i.status='running'`, [runId])).rows[0];
  if (!item) return false;
  // The worker retries lost uploads and then gives the real result; wait a while for it.
  if (!isTerminalJob(item.status) || item.uploading) return true;
  const o = outcomeOf(item);
  await c.query('UPDATE test_run_items SET status=$3,findings=$4,note=$5 WHERE run_id=$1 AND position=$2', [runId, item.position, o.status, o.findings, o.note?.slice(0, 1000) ?? null]);
  return false;
}

/** Stops the run and cancels its current job. Finished answers stay; `resumeTestRun` goes on from there. */
export async function stopTestRun(pool: pg.Pool, runId: string, actor: string): Promise<TestRunView> {
  await transaction(pool, async c => {
    if (!(await c.query("SELECT 1 FROM test_runs WHERE id=$1 AND status='running' FOR UPDATE", [runId])).rowCount) throw fail(409, 'This test run is not active');
    // A job that is just ending finishes first, so its answer is kept.
    await c.query("SELECT 1 FROM jobs WHERE id=(SELECT job_id FROM test_run_items WHERE run_id=$1 AND status='running') FOR UPDATE", [runId]);
    if (await settleItem(c, runId)) {
      const job = (await c.query("UPDATE test_run_items SET status='cancelled',note='Stopped' WHERE run_id=$1 AND status='running' RETURNING job_id", [runId])).rows[0].job_id;
      await c.query("UPDATE jobs SET status='cancelled',updated_at=now() WHERE id=$1 AND status IN ('queued','running')", [job]);
      await c.query('UPDATE model_tokens SET revoked=true WHERE job_id=$1', [job]);
    }
    await c.query("UPDATE test_runs SET status='stopped' WHERE id=$1", [runId]);
    await audit(c, actor, 'test-run.stop', runId, {});
  });
  return getTestRun(pool, runId);
}

/** Goes on with a stopped run, or repeats the items of a finished one that got no answer. Passed and failed ones stay. */
export async function resumeTestRun(pool: pg.Pool, runId: string, actor: string): Promise<TestRunView> {
  await transaction(pool, async c => {
    const run = (await c.query('SELECT * FROM test_runs WHERE id=$1 FOR UPDATE', [runId])).rows[0];
    if (!run) throw fail(404, 'Unknown test run');
    if (run.status === 'running') throw fail(409, 'This test run is already active');
    const again = await c.query("UPDATE test_run_items SET attempt=attempt+1,status='pending',job_id=NULL,note=NULL WHERE run_id=$1 AND status IN ('blocked','interrupted','cancelled')", [runId]);
    const pending = (await c.query("SELECT count(*)::int AS n FROM test_run_items WHERE run_id=$1 AND status='pending'", [runId])).rows[0].n;
    if (!pending && run.status === 'finished') throw fail(409, 'Every test of this run has an answer; nothing to resume');
    await c.query("UPDATE test_runs SET status='running',result=NULL,comparison=NULL,finished_at=NULL WHERE id=$1", [runId]);
    await audit(c, actor, 'test-run.resume', runId, {repeated: again.rowCount, pending});
  }).catch(e => { throw alreadyActive(e); });
  await advanceTestRun(pool, runId);
  return getTestRun(pool, runId);
}

const VIEW = `SELECT r.id, p.name AS project, r.mode, r.status, r.result, r.created_by AS "createdBy", r.created_at AS "createdAt", r.finished_at AS "finishedAt", r.comparison
  FROM test_runs r JOIN projects p ON p.id=r.project_id`;
export async function getTestRun(db: Q, runId: string): Promise<TestRunView> {
  const run = (await db.query(`${VIEW} WHERE r.id=$1`, [runId])).rows[0];
  if (!run) throw fail(404, 'Unknown test run');
  const items = (await db.query(
    `SELECT position, test_type AS "testType", environment, target_id AS "targetId", status, reason, estimate_seconds AS "estimateSeconds", job_id AS "jobId", note, findings, side, round
     FROM test_run_items WHERE run_id=$1 ORDER BY position`, [runId])).rows as TestRunItem[];
  const current = items.find(i => i.status === 'running' && i.jobId);
  const waitingFor = current && (await explainQueuedJob(db, current.jobId!))?.waitingFor;
  if (waitingFor) current.note = `Waiting for ${waitingFor}`;
  return {...run, items: items.map(i => ({...i, name: findTestType(i.testType)?.name ?? i.testType, note: i.note && redact(i.note)}))};
}

export async function getTestRunFindings(db: Q, runId: string): Promise<TestRunFindings> {
  const run = await getTestRun(db, runId);
  // The item points at its latest job. The idempotency key also identifies earlier attempts after a resume.
  const rows = (await db.query(
    `SELECT j.id, j.project_id, j.environment_id, j.target_id, i.test_type, ${OUTCOME_COLUMNS}
     FROM test_run_items i JOIN test_runs r ON r.id=i.run_id JOIN jobs j ON j.project_id=r.project_id
       AND (j.id=i.job_id OR (j.idempotency_key LIKE $2 AND split_part(j.idempotency_key, ':', 3)=i.position::text))
     WHERE r.id=$1 ORDER BY i.position, j.created_at, j.id`, [runId, `test-run:${runId}:%`])).rows;
  const jobs = rows.map(r => ({
    id: r.id, projectId: r.project_id, environmentId: r.environment_id, targetId: r.target_id, testType: r.test_type,
    status: r.status, summary: r.summary, truncated: r.truncated === true, assertions: parseAssertions(r.assertions),
  }));
  const keys = new Map(jobs.map(j => [j.id, new Map(failedTestAssertions(j.testType, j.assertions)
    .map(a => [a, fingerprintFor(probeKeyFor(j.projectId, j.environmentId, a.probe), a.probe, a.signature)]))]));
  const fingerprints = [...new Set([...keys.values()].flatMap(key => [...key.values()]))];
  const incidents = new Map<string, RunFindingIncident>();
  if (fingerprints.length) {
    const linked = (await db.query(
      `SELECT i.fingerprint, i.id, i.status, i.first_seen_at < r.created_at AS seen_before
       FROM test_runs r JOIN incidents i ON i.project_id=r.project_id WHERE r.id=$2 AND i.fingerprint=ANY($1)`,
      [fingerprints, runId])).rows;
    for (const i of linked) incidents.set(i.fingerprint, {id: i.id, status: i.status, seenBeforeRun: i.seen_before});
  }
  const {findings, occurrences} = groupRunFindings(jobs, (j: RunFindingJob, a) => keys.get(j.id)!.get(a)!, incidents);
  const unanswered = unansweredRunTests(run.items, jobs);
  const report = {runId, status: run.status, result: run.result, occurrences, findings, unanswered};
  return JSON.parse(JSON.stringify(report, (key, value) => {
    if (/^(?:password|passwd|secret|api[_-]?key|token|authorization|cookie)$/i.test(key)) return '[REDACTED]';
    return typeof value === 'string' ? redact(value) : value;
  }));
}
/** Newest first, without items but with a count per status. */
export async function listTestRuns(db: Q, projectName?: string) {
  return (await db.query(`SELECT v.*, (SELECT jsonb_object_agg(status,n) FROM (SELECT status,count(*)::int AS n FROM test_run_items WHERE run_id=v.id GROUP BY status) s) AS counts
    FROM (${VIEW} WHERE $1::text IS NULL OR p.name=$1 ORDER BY r.created_at DESC LIMIT 50) v ORDER BY v."createdAt" DESC`, [projectName ?? null])).rows;
}

export async function testRunTick(pool: pg.Pool) {
  for (const {id} of (await pool.query("SELECT id FROM test_runs WHERE status='running'")).rows) await advanceTestRun(pool, id);
}
/** Job ends arrive over the bus; the timer picks up runs whose event was missed, e.g. during a restart. */
export function startTestRuns(pool: pg.Pool, events: EventBus | undefined, log: (m: string) => void, intervalMs = 10_000) {
  let busy: Promise<unknown> = Promise.resolve();
  const enqueue = (work: () => Promise<unknown>) => { busy = busy.then(work).catch(e => log('test run failed to advance: ' + redact(String((e as Error).message)).slice(0, 200))); };
  const onEvent = (e: BusEvent) => {
    if (e.type !== 'job.updated' || !isTerminalJob(String(e.data.status))) return;
    enqueue(async () => {
      const run = (await pool.query("SELECT i.run_id FROM test_run_items i WHERE i.job_id=$1 AND i.status='running'", [e.data.id])).rows[0];
      if (run) await advanceTestRun(pool, run.run_id);
    });
  };
  events?.on('event', onEvent);
  enqueue(() => testRunTick(pool));
  const timer = setInterval(() => enqueue(() => testRunTick(pool)), intervalMs);
  timer.unref();
  return () => { clearInterval(timer); events?.off('event', onEvent); };
}

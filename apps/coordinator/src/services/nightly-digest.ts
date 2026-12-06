import crypto from 'node:crypto';
import type pg from 'pg';
import {buildNightlyDigest, featureCoverageDigest, renderNightlyDigestMarkdown, type DigestFeatureRun, type DigestIncident, type NightlyDigest} from '../../../../packages/contracts/src/index.ts';
import {config, redact} from '../config.ts';
import {setting} from '../db/settings.ts';

/**
 * W11 Y2.1: the developer's morning digest of last night's staging runs. Read-only over incidents, jobs, decision cards,
 * artifacts and model_usage; the result is stored in `nightly_digests` (Markdown + structured summary) and shown in the
 * dashboard. Every text field is redacted (tokens, emails, phone numbers) before it is rendered.
 * Scheduled once per local day by `startDigestTimer` (setting `digest`: {enabled, time, timeZone, since, runDigests}).
 * D-43 (2026-12-06): the default is 10:00 Asia/Kathmandu; an old `hourUtc` setting still works (read as UTC).
 * D-43 also adds the run digest: when a dashboard prompt run has finished all its linked jobs, the same timer stores
 * a digest of just that run (trigger 'run', `prompt_run_id`), listed with the daily ones and shown on the run page.
 */
type Q = pg.Pool | pg.PoolClient;

const MAX_SINCE_MS = 7 * 24 * 3600_000;
/** `24h`, `90m`, `2d` or an ISO time; at most 7 days back. */
export function parseSince(since: string | undefined, now = Date.now()): number {
  const s = String(since ?? '24h').trim();
  const rel = /^(\d{1,4})\s*([mhd])$/i.exec(s);
  const ms = rel ? Number(rel[1]) * {m: 60_000, h: 3600_000, d: 86_400_000}[rel[2].toLowerCase() as 'm' | 'h' | 'd'] : now - Date.parse(s);
  if (!Number.isFinite(ms) || ms <= 0) throw Object.assign(Error('since must be like 24h, 90m, 2d or an ISO time in the past'), {statusCode: 400});
  return now - Math.min(ms, MAX_SINCE_MS);
}

const scrub = (s: unknown, max = 300) => redact(String(s ?? ''))
  .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
  .replace(/\+\d[\d -]{7,}\d|\b\d{10,}\b/g, '[number]')
  .slice(0, max);

export type DigestOptions = {since?: string; environment?: string; project?: string; now?: number;
  /** D-43 run digest: only these jobs and the findings seen in them, from `sinceIso` (the run's start). */
  jobIds?: string[]; sinceIso?: string; promptRun?: NightlyDigest['promptRun'];
  /** D-43: in-scope runs without a reach before an implemented feature is listed as a coverage gap (daily digest only). */
  featureGapRuns?: number};

const FEATURE_LOOKBACK_DAYS = 30;

export async function buildNightlyDigestFor(db: Q, opts: DigestOptions = {}): Promise<NightlyDigest> {
  const now = opts.now ?? Date.now();
  const jobIds = opts.jobIds ?? null;
  const sinceMs = jobIds && opts.sinceIso ? Math.min(Date.parse(opts.sinceIso), now) : parseSince(opts.since, now);
  const sinceIso = new Date(sinceMs).toISOString(), untilIso = new Date(now).toISOString();
  // Default scope: every staging environment (W11: the real staging server). `environment` picks one by name.
  // A run digest is scoped by its jobs instead: the environments those jobs ran in, whatever their kind.
  const envs = (jobIds
    ? await db.query(`SELECT DISTINCT e.id, e.name FROM environments e JOIN jobs j ON j.environment_id=e.id WHERE j.id=ANY($1::uuid[])`, [jobIds])
    : await db.query(
      `SELECT e.id, e.name FROM environments e JOIN projects p ON p.id=e.project_id
       WHERE ($1::text IS NULL AND e.kind='staging' OR e.name=$1) AND ($2::text IS NULL OR p.name=$2)`,
      [opts.environment ?? null, opts.project ?? null])).rows as {id: string; name: string}[];
  const envIds = envs.map(e => e.id);
  const runs = (await db.query(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE status='passed')::int AS passed, count(*) FILTER (WHERE status='failed')::int AS failed,
       count(*) FILTER (WHERE status IN ('blocked','interrupted'))::int AS blocked, count(DISTINCT device_id)::int AS devices
     FROM jobs WHERE environment_id=ANY($1::uuid[])
       AND ($4::uuid[] IS NULL AND device_id IS NOT NULL AND created_at >= $2 AND created_at <= $3 OR id=ANY($4::uuid[]))`,
    [envIds, sinceIso, untilIso, jobIds])).rows[0] ?? {total: 0, passed: 0, failed: 0, blocked: 0, devices: 0};
  const rows = (await db.query(
    `SELECT i.id, i.title, i.severity, i.defect_class, i.location, i.classification, i.evidence_level, i.rank_score, i.cluster_id,
       c.title AS cluster_title, i.first_seen_at, i.last_seen_at, i.occurrence_count, i.last_job_id, i.job_id, i.details->'serverSide' AS server_side,
       o.sightings, o.runs
     FROM incidents i
     LEFT JOIN finding_clusters c ON c.id=i.cluster_id
     JOIN LATERAL (SELECT count(*)::int AS sightings, count(DISTINCT job_id)::int AS runs FROM incident_occurrences
       WHERE incident_id=i.id AND seen_at >= $2 AND seen_at <= $3 AND ($4::uuid[] IS NULL OR job_id=ANY($4::uuid[]))) o ON true
     WHERE i.environment_id=ANY($1::uuid[]) AND i.last_seen_at >= $2 AND i.status NOT IN ('dismissed','resolved') AND o.sightings > 0
     ORDER BY i.last_seen_at DESC LIMIT 2000`,
    [envIds, sinceIso, untilIso, jobIds])).rows;
  const ids = rows.map(r => r.id);
  const cards = ids.length ? (await db.query(
    `SELECT DISTINCT ON (created_incident_id) created_incident_id AS id, minimal_steps FROM decision_cards
     WHERE created_incident_id=ANY($1::uuid[]) ORDER BY created_incident_id, created_at DESC`, [ids])).rows : [];
  const steps = new Map(cards.map(c => [c.id, Array.isArray(c.minimal_steps) ? c.minimal_steps : []]));
  const evidenceJobs = [...new Set(rows.map(r => r.last_job_id ?? r.job_id).filter(Boolean))];
  const artifacts = evidenceJobs.length ? (await db.query(
    `SELECT id, job_id FROM artifacts WHERE job_id=ANY($1::uuid[]) AND status='available'
       AND (mime LIKE 'image/%' OR mime LIKE 'video/%') ORDER BY created_at DESC`, [evidenceJobs])).rows : [];
  const evidenceByJob = new Map<string, string[]>();
  for (const a of artifacts) evidenceByJob.set(a.job_id, [...(evidenceByJob.get(a.job_id) ?? []), a.id].slice(0, 3));
  const modelUse = (await db.query(
    `SELECT u.model, count(*)::int AS calls, COALESCE(sum(u.input_tokens),0)::int AS "inputTokens", COALESCE(sum(u.output_tokens),0)::int AS "outputTokens"
     FROM model_usage u JOIN jobs j ON j.id=u.job_id WHERE j.environment_id=ANY($1::uuid[]) AND u.created_at >= $2 AND u.created_at <= $3
       AND ($4::uuid[] IS NULL OR j.id=ANY($4::uuid[]))
     GROUP BY u.model ORDER BY calls DESC LIMIT 10`, [envIds, sinceIso, untilIso, jobIds])).rows;

  const incidents: DigestIncident[] = rows.map(r => {
    const jobId = r.last_job_id ?? r.job_id ?? null;
    const s = r.server_side && typeof r.server_side === 'object' ? r.server_side : null;
    return {
      id: r.id, title: scrub(r.title, 240), severity: ['P0', 'P1', 'P2', 'P3'].includes(r.severity) ? r.severity : null,
      defectClass: r.defect_class ?? null, location: r.location ? scrub(r.location, 160) : null, classification: r.classification ?? null,
      evidenceLevel: typeof r.evidence_level === 'number' ? r.evidence_level : null, rankScore: r.rank_score === null || r.rank_score === undefined ? null : Number(r.rank_score),
      clusterId: r.cluster_id ?? null, clusterTitle: r.cluster_title ? scrub(r.cluster_title, 240) : null,
      firstSeenAt: new Date(r.first_seen_at ?? r.last_seen_at).toISOString(), lastSeenAt: new Date(r.last_seen_at).toISOString(),
      windowSightings: Number(r.sightings ?? 0), windowRuns: Number(r.runs ?? 0), totalSightings: Number(r.occurrence_count ?? 1),
      steps: (steps.get(r.id) ?? []).slice(0, 12).map((x: unknown) => scrub(x, 120)),
      serverSide: s ? {side: String(s.side ?? 'unknown'), excerpt: s.excerpt ? scrub(s.excerpt, 240) : null, reason: s.reason ? scrub(s.reason, 200) : null} : null,
      lastJobId: jobId, evidenceArtifactIds: jobId ? evidenceByJob.get(jobId) ?? [] : [],
    };
  });
  // D-43: product feature coverage (runs whose job carried a feature brief); coverage gaps only in the daily digest.
  const featureRows = (await db.query(
    `SELECT id, created_at, result->'details'->'featureCoverage' AS fc FROM jobs
     WHERE environment_id=ANY($1::uuid[]) AND engine='mobile-explore' AND jsonb_typeof(result->'details'->'featureCoverage')='object'
       AND ($4::uuid[] IS NULL AND created_at > $2::timestamptz - make_interval(days => $5::int) AND created_at <= $3 OR id=ANY($4::uuid[]))
     ORDER BY created_at LIMIT 2000`, [envIds, sinceIso, untilIso, jobIds, FEATURE_LOOKBACK_DAYS])).rows;
  const featureRuns: DigestFeatureRun[] = featureRows.filter(r => Array.isArray(r.fc?.features)).map(r => ({jobId: r.id, at: new Date(r.created_at).toISOString(), coverage: {
    features: r.fc.features.slice(0, 500).map((f: any) => ({id: String(f.id), name: scrub(f.name, 160), area: f.area ?? null, activation: String(f.activation ?? ''),
      gapEligible: f.gapEligible === true, state: f.state === 'exercised' || f.state === 'reached' ? f.state : 'not-reached'})),
    inactiveByDesign: Array.isArray(r.fc.inactiveByDesign) ? r.fc.inactiveByDesign : [],
    expectationChecks: r.fc.expectationChecks ?? {checked: 0, consistent: 0, contradictions: 0}}}));
  const windowRuns = jobIds ? featureRuns : featureRuns.filter(r => Date.parse(r.at) >= sinceMs);
  const features = featureCoverageDigest(windowRuns, jobIds ? [] : featureRuns, sinceMs, opts.featureGapRuns ?? 3);
  return buildNightlyDigest({generatedAt: new Date(now).toISOString(), sinceIso, untilIso, environments: envs.map(e => e.name), runs, incidents, modelUse,
    ...(opts.promptRun ? {promptRun: opts.promptRun} : {}), features});
}

export function digestLink(base = config.publicUrl) {
  const root = base.replace(/\/+$/, '');
  return (kind: 'bug' | 'run' | 'artifact', id: string) => kind === 'artifact' ? `${root}/api/v1/artifacts/${id}` : `${root}/#${kind}/${id}`;
}

export type DigestTrigger = 'schedule' | 'cli' | 'dashboard' | 'run';

/**
 * Build, render and store one digest. A scheduled digest is stored at most once per day (unique index on `digest_day`;
 * `opts.day` is the schedule's local day) and a run digest at most once per prompt run (unique `prompt_run_id`).
 */
export async function generateNightlyDigest(db: Q, trigger: DigestTrigger, opts: DigestOptions & {day?: string} = {}) {
  const digest = await buildNightlyDigestFor(db, opts);
  const markdown = renderNightlyDigestMarkdown(digest, digestLink());
  const id = crypto.randomUUID();
  const run = trigger === 'run' ? digest.promptRun ?? null : null;
  const summary = {counts: digest.counts, runs: digest.runs, environments: digest.environments, kind: run ? 'run' : 'daily',
    ...(digest.features ? {features: {inScope: digest.features.inScope, reached: digest.features.reached, exercised: digest.features.exercised,
      notReached: digest.features.notReached.length, gaps: digest.features.gaps.length, inactiveByDesign: digest.features.inactiveByDesign}} : {}),
    ...(run ? {promptRun: run} : {}),
    top: digest.newFindings.concat(digest.repeatFindings).slice(0, 5).map(g => ({title: g.title, severity: g.severity, isNew: g.isNew, serverSide: g.serverSide?.side ?? null, bugId: g.representative.id}))};
  const inserted = await db.query(
    run
      ? `INSERT INTO nightly_digests(id,digest_day,trigger,since_at,until_at,markdown,summary,prompt_run_id) VALUES($1,$2::date,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (prompt_run_id) WHERE prompt_run_id IS NOT NULL DO NOTHING RETURNING id`
      : `INSERT INTO nightly_digests(id,digest_day,trigger,since_at,until_at,markdown,summary) VALUES($1,$2::date,$3,$4,$5,$6,$7)
         ON CONFLICT (digest_day) WHERE trigger='schedule' DO NOTHING RETURNING id`,
    [id, opts.day ?? digest.untilIso.slice(0, 10), trigger, digest.sinceIso, digest.untilIso, markdown, summary, ...(run ? [run.id] : [])]);
  return {id: inserted.rowCount ? id : null, digest, markdown};
}

export const DEFAULT_DIGEST_TIME = '10:00';
export const DEFAULT_DIGEST_TIME_ZONE = 'Asia/Kathmandu';

/** Digest settings. `time` is HH:MM in `timeZone`; `runDigests` (default on) makes a digest when a prompt run ends. */
export type DigestSettings = {enabled: boolean; time: string; timeZone: string; since: string; runDigests: boolean;
  /** D-43: runs without a reach before an implemented feature is listed once as a coverage gap (absent = 3). */
  featureGapRuns?: number};

export function validTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', {timeZone: tz.trim()});
    return true;
  } catch {
    return false;
  }
}

/**
 * Read `settings.digest`. Order: `time` (with `timeZone`, default Asia/Kathmandu); else an old `hourUtc` (read as UTC,
 * so settings written before D-43 keep their meaning); else 10:00 Asia/Kathmandu (= 04:15 UTC).
 */
export function parseDigestSettings(v: any): DigestSettings {
  const time = typeof v?.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.time.trim()) ? v.time.trim() : null;
  const hour = Number(v?.hourUtc);
  const legacy = !time && v?.hourUtc !== undefined && v?.hourUtc !== null && Number.isInteger(hour) && hour >= 0 && hour <= 23;
  const timeZone = validTimeZone(v?.timeZone) ? v.timeZone.trim() : legacy ? 'UTC' : DEFAULT_DIGEST_TIME_ZONE;
  return {enabled: v?.enabled !== false, time: time ?? (legacy ? `${String(hour).padStart(2, '0')}:00` : DEFAULT_DIGEST_TIME), timeZone,
    since: typeof v?.since === 'string' ? v.since : '24h', runDigests: v?.runDigests !== false,
    ...(Number.isInteger(v?.featureGapRuns) && v.featureGapRuns >= 1 && v.featureGapRuns <= 50 ? {featureGapRuns: v.featureGapRuns} : {})};
}

export async function digestSettings(db: Q): Promise<DigestSettings> {
  return parseDigestSettings(await setting('digest', db as any));
}

/** The local day (YYYY-MM-DD) and the minutes since local midnight of `now` in `timeZone`. */
export function localClock(now: number, timeZone: string): {day: string; minutes: number} {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'})
    .formatToParts(new Date(now)).map(p => [p.type, p.value]));
  return {day: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute)};
}

/** The local day a scheduled digest is due for now (past the local time, none stored for that day yet), or null. */
export async function scheduledDigestDay(db: Q, now = Date.now()): Promise<string | null> {
  const s = await digestSettings(db);
  if (!s.enabled) return null;
  const clock = localClock(now, s.timeZone);
  const [h, m] = s.time.split(':').map(Number);
  if (clock.minutes < h * 60 + m) return null;
  return (await db.query("SELECT 1 FROM nightly_digests WHERE trigger='schedule' AND digest_day=$1::date", [clock.day])).rowCount ? null : clock.day;
}

export async function scheduledDigestDue(db: Q, now = Date.now()): Promise<boolean> {
  return (await scheduledDigestDay(db, now)) !== null;
}

const TERMINAL = ['passed', 'failed', 'blocked', 'cancelled', 'interrupted'];
export type FinishedPromptRun = {runId: string; jobIds: string[]; startedAt: string; text: string | null};

/**
 * D-43: prompt runs started in the last 7 days that have fully finished and have no run digest yet. A job belongs to a
 * run by `input.promptRun.id` (Android) or by its idempotency key `prompt-run:<run id>:<n>` (every prompt job, iOS too).
 */
export async function finishedPromptRunsWithoutDigest(db: Q, limit = 5): Promise<FinishedPromptRun[]> {
  const rows = (await db.query(
    `SELECT r.run_id, r.job_ids, r.started_at, r.text FROM (
       SELECT COALESCE(input->'promptRun'->>'id', substring(idempotency_key from '^prompt-run:([0-9a-fA-F-]{36}):')) AS run_id,
         array_agg(id ORDER BY idempotency_key, created_at) AS job_ids, min(created_at) AS started_at,
         min(COALESCE(input->'promptRun'->>'text', input->>'goal')) AS text, bool_and(status = ANY($1::text[])) AS done
       FROM jobs WHERE (input ? 'promptRun' OR idempotency_key LIKE 'prompt-run:%') AND created_at > now() - interval '7 days' GROUP BY 1) r
     WHERE r.done AND r.run_id ~* '^[0-9a-f-]{36}$'
       AND NOT EXISTS (SELECT 1 FROM nightly_digests d WHERE d.prompt_run_id = r.run_id::uuid)
     ORDER BY r.started_at LIMIT $2`, [TERMINAL, limit])).rows;
  return rows.map(r => ({runId: r.run_id, jobIds: r.job_ids, startedAt: new Date(r.started_at).toISOString(), text: r.text ?? null}));
}

/** Make the run digest of one finished prompt run (stored once; a second call returns id null). */
export async function generateRunDigest(db: Q, run: FinishedPromptRun, now = Date.now()) {
  return generateNightlyDigest(db, 'run', {jobIds: run.jobIds, sinceIso: run.startedAt, now,
    promptRun: {id: run.runId, text: run.text ? scrub(run.text, 200) : null, jobs: run.jobIds.length, firstJobId: run.jobIds[0] ?? null}});
}

/** One timer pass: the daily digest when due, then the run digests of finished prompt runs (when `runDigests` is on). */
export async function digestTick(pool: Q, log: (m: string) => void, now = Date.now()) {
  const s = await digestSettings(pool);
  const day = await scheduledDigestDay(pool, now);
  if (day) {
    const r = await generateNightlyDigest(pool, 'schedule', {since: s.since, day, now, featureGapRuns: s.featureGapRuns});
    if (r.id) log(`daily digest ${r.id} (${s.time} ${s.timeZone}): ${r.digest.counts.newGroups} new, ${r.digest.counts.repeatGroups} repeat, ${r.digest.counts.selfIssues} TestingAgent issue(s)`);
  }
  if (!s.enabled || !s.runDigests) return;
  for (const run of await finishedPromptRunsWithoutDigest(pool)) {
    const r = await generateRunDigest(pool, run, now);
    if (r.id) log(`run digest ${r.id} for prompt run ${run.runId.slice(0, 8)}: ${r.digest.counts.groups} finding group(s)`);
  }
}

/**
 * Digest timer (checks every 5 min, `DIGEST_TICK_MS`). On by default (read-only work); `settings.digest.enabled=false`
 * turns it off. Default time 10:00 Asia/Kathmandu (D-43).
 */
export function startDigestTimer(pool: pg.Pool, log: (m: string) => void, intervalMs = Number(process.env.DIGEST_TICK_MS || 300_000)) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await digestTick(pool, log);
    } catch (e) {
      log('digest failed: ' + redact(String((e as Error).message)).slice(0, 200));
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

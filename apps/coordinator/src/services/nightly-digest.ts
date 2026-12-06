import crypto from 'node:crypto';
import type pg from 'pg';
import {buildNightlyDigest, renderNightlyDigestMarkdown, type DigestIncident, type NightlyDigest} from '../../../../packages/contracts/src/index.ts';
import {config, redact} from '../config.ts';
import {setting} from '../db/settings.ts';

/**
 * W11 Y2.1: the developer's morning digest of last night's staging runs. Read-only over incidents, jobs, decision cards,
 * artifacts and model_usage; the result is stored in `nightly_digests` (Markdown + structured summary) and shown in the
 * dashboard. Every text field is redacted (tokens, emails, phone numbers) before it is rendered.
 * Scheduled once per UTC day by `startDigestTimer` (setting `digest`: {enabled, hourUtc, since}).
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

export type DigestOptions = {since?: string; environment?: string; project?: string; now?: number};

export async function buildNightlyDigestFor(db: Q, opts: DigestOptions = {}): Promise<NightlyDigest> {
  const now = opts.now ?? Date.now();
  const sinceMs = parseSince(opts.since, now);
  const sinceIso = new Date(sinceMs).toISOString(), untilIso = new Date(now).toISOString();
  // Default scope: every staging environment (W11: the real staging server). `environment` picks one by name.
  const envs = (await db.query(
    `SELECT e.id, e.name FROM environments e JOIN projects p ON p.id=e.project_id
     WHERE ($1::text IS NULL AND e.kind='staging' OR e.name=$1) AND ($2::text IS NULL OR p.name=$2)`,
    [opts.environment ?? null, opts.project ?? null])).rows as {id: string; name: string}[];
  const envIds = envs.map(e => e.id);
  const runs = (await db.query(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE status='passed')::int AS passed, count(*) FILTER (WHERE status='failed')::int AS failed,
       count(*) FILTER (WHERE status IN ('blocked','interrupted'))::int AS blocked, count(DISTINCT device_id)::int AS devices
     FROM jobs WHERE environment_id=ANY($1::uuid[]) AND device_id IS NOT NULL AND created_at >= $2 AND created_at <= $3`,
    [envIds, sinceIso, untilIso])).rows[0] ?? {total: 0, passed: 0, failed: 0, blocked: 0, devices: 0};
  const rows = (await db.query(
    `SELECT i.id, i.title, i.severity, i.defect_class, i.location, i.classification, i.evidence_level, i.rank_score, i.cluster_id,
       c.title AS cluster_title, i.first_seen_at, i.last_seen_at, i.occurrence_count, i.last_job_id, i.job_id, i.details->'serverSide' AS server_side,
       o.sightings, o.runs
     FROM incidents i
     LEFT JOIN finding_clusters c ON c.id=i.cluster_id
     JOIN LATERAL (SELECT count(*)::int AS sightings, count(DISTINCT job_id)::int AS runs FROM incident_occurrences
       WHERE incident_id=i.id AND seen_at >= $2 AND seen_at <= $3) o ON true
     WHERE i.environment_id=ANY($1::uuid[]) AND i.last_seen_at >= $2 AND i.status NOT IN ('dismissed','resolved') AND o.sightings > 0
     ORDER BY i.last_seen_at DESC LIMIT 2000`,
    [envIds, sinceIso, untilIso])).rows;
  const ids = rows.map(r => r.id);
  const cards = ids.length ? (await db.query(
    `SELECT DISTINCT ON (created_incident_id) created_incident_id AS id, minimal_steps FROM decision_cards
     WHERE created_incident_id=ANY($1::uuid[]) ORDER BY created_incident_id, created_at DESC`, [ids])).rows : [];
  const steps = new Map(cards.map(c => [c.id, Array.isArray(c.minimal_steps) ? c.minimal_steps : []]));
  const jobIds = [...new Set(rows.map(r => r.last_job_id ?? r.job_id).filter(Boolean))];
  const artifacts = jobIds.length ? (await db.query(
    `SELECT id, job_id FROM artifacts WHERE job_id=ANY($1::uuid[]) AND status='available'
       AND (mime LIKE 'image/%' OR mime LIKE 'video/%') ORDER BY created_at DESC`, [jobIds])).rows : [];
  const evidenceByJob = new Map<string, string[]>();
  for (const a of artifacts) evidenceByJob.set(a.job_id, [...(evidenceByJob.get(a.job_id) ?? []), a.id].slice(0, 3));
  const modelUse = (await db.query(
    `SELECT u.model, count(*)::int AS calls, COALESCE(sum(u.input_tokens),0)::int AS "inputTokens", COALESCE(sum(u.output_tokens),0)::int AS "outputTokens"
     FROM model_usage u JOIN jobs j ON j.id=u.job_id WHERE j.environment_id=ANY($1::uuid[]) AND u.created_at >= $2 AND u.created_at <= $3
     GROUP BY u.model ORDER BY calls DESC LIMIT 10`, [envIds, sinceIso, untilIso])).rows;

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
  return buildNightlyDigest({generatedAt: new Date(now).toISOString(), sinceIso, untilIso, environments: envs.map(e => e.name), runs, incidents, modelUse});
}

export function digestLink(base = config.publicUrl) {
  const root = base.replace(/\/+$/, '');
  return (kind: 'bug' | 'run' | 'artifact', id: string) => kind === 'artifact' ? `${root}/api/v1/artifacts/${id}` : `${root}/#${kind}/${id}`;
}

/** Build, render and store one digest. A scheduled digest is stored at most once per UTC day (unique index). */
export async function generateNightlyDigest(db: Q, trigger: 'schedule' | 'cli' | 'dashboard', opts: DigestOptions = {}) {
  const digest = await buildNightlyDigestFor(db, opts);
  const markdown = renderNightlyDigestMarkdown(digest, digestLink());
  const id = crypto.randomUUID();
  const summary = {counts: digest.counts, runs: digest.runs, environments: digest.environments,
    top: digest.newFindings.concat(digest.repeatFindings).slice(0, 5).map(g => ({title: g.title, severity: g.severity, isNew: g.isNew, serverSide: g.serverSide?.side ?? null, bugId: g.representative.id}))};
  const inserted = await db.query(
    `INSERT INTO nightly_digests(id,digest_day,trigger,since_at,until_at,markdown,summary) VALUES($1,$2::date,$3,$4,$5,$6,$7)
     ON CONFLICT (digest_day) WHERE trigger='schedule' DO NOTHING RETURNING id`,
    [id, digest.untilIso.slice(0, 10), trigger, digest.sinceIso, digest.untilIso, markdown, summary]);
  return {id: inserted.rowCount ? id : null, digest, markdown};
}

export type DigestSettings = {enabled: boolean; hourUtc: number; since: string};
export async function digestSettings(db: Q): Promise<DigestSettings> {
  const v = await setting('digest', db as any);
  const hour = Number(v?.hourUtc);
  return {enabled: v?.enabled !== false, hourUtc: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 2, since: typeof v?.since === 'string' ? v.since : '24h'};
}

/** Is a scheduled digest due now: past the hour (UTC) and none stored for today yet. */
export async function scheduledDigestDue(db: Q, now = Date.now()): Promise<boolean> {
  const s = await digestSettings(db);
  if (!s.enabled || new Date(now).getUTCHours() < s.hourUtc) return false;
  const day = new Date(now).toISOString().slice(0, 10);
  return !(await db.query("SELECT 1 FROM nightly_digests WHERE trigger='schedule' AND digest_day=$1::date", [day])).rowCount;
}

/** Daily timer (checks every 5 min). On by default (read-only work); `settings.digest.enabled=false` turns it off. */
export function startDigestTimer(pool: pg.Pool, log: (m: string) => void, intervalMs = Number(process.env.DIGEST_TICK_MS || 300_000)) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      if (await scheduledDigestDue(pool)) {
        const s = await digestSettings(pool);
        const r = await generateNightlyDigest(pool, 'schedule', {since: s.since});
        if (r.id) log(`nightly digest ${r.id}: ${r.digest.counts.newGroups} new, ${r.digest.counts.repeatGroups} repeat, ${r.digest.counts.selfIssues} TestingAgent issue(s)`);
      }
    } catch (e) {
      log('nightly digest failed: ' + redact(String((e as Error).message)).slice(0, 200));
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

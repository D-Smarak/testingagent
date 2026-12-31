import crypto from 'node:crypto';
import type pg from 'pg';
import {redact} from '../config.ts';
import {UX_RUBRIC_VERSION, groundedDiagnosisSchema} from '../../../../packages/contracts/src/index.ts';

/**
 * A4 model engines (diagnose, ux-review): inputs are resolved by the coordinator at lease time from the job's own
 * project, recorded as a job event, and results are only accepted for exactly those inputs. Workers never choose
 * which incidents or artifacts they may read.
 */
type Q = pg.Pool | pg.PoolClient;
const SEVERITY = ['P0', 'P1', 'P2', 'P3'];
const clamp = (v: unknown, lo: number, hi: number, d: number) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.trunc(Number(v)))) : d);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function investigationHistory(db: Q, projectId: string, environmentId: string) {
  const {rows} = await db.query(
    `WITH surfaces(surface) AS (VALUES ('web'),('api'),('websocket'),('flutter'),('android'),('all')),
      open AS (SELECT id,surface FROM incidents WHERE project_id=$1 AND environment_id=$2 AND status NOT IN ('dismissed','resolved')),
      visits AS (SELECT DISTINCT surface,location FROM screen_coverage WHERE project_id=$1 AND environment_id=$2 AND visit_count>0)
      SELECT s.surface,
        (SELECT count(*)::int FROM open o WHERE s.surface='all' OR o.surface=s.surface) AS open,
        (SELECT count(*)::int FROM open o WHERE (s.surface='all' OR o.surface=s.surface) AND EXISTS
          (SELECT 1 FROM incident_diagnoses d WHERE d.incident_id=o.id AND d.status='grounded')) AS diagnosed,
        (SELECT count(*)::int FROM visits v WHERE s.surface='all' OR v.surface=s.surface) AS visited
      FROM surfaces s`, [projectId, environmentId]);
  return Object.fromEntries(rows.map(({surface, ...counts}) => [surface, counts]));
}

export async function investigationProfiles(db: Q, projectId: string, environmentId: string) {
  const {rows} = await db.query(
    `SELECT id,updated_at AS "measuredAt",status,
      result->'details'->>'profile' AS profile, result->'details'->'frames' AS frames,
      result->'details'->'buildP95Ms' AS "buildP95Ms", result->'details'->'rasterP95Ms' AS "rasterP95Ms",
      result->'details'->'totalP95Ms' AS "totalP95Ms", result->'details'->'pssKiB' AS "pssKiB",
      result->'details'->'cpuPercent' AS "cpuPercent"
    FROM jobs WHERE project_id=$1 AND environment_id=$2 AND engine='android-profile'
      AND status IN ('passed','blocked') AND updated_at>now()-interval '24 hours'
      AND result->'details'->>'profile' LIKE 'ta-%'
    ORDER BY updated_at DESC LIMIT 12`, [projectId, environmentId]);
  return rows;
}

export async function investigationSocketHistory(db: Q, projectId: string, environmentId: string) {
  const {rows} = await db.query(
    `SELECT DISTINCT ON (input->>'scenario') id, input->>'scenario' AS scenario, updated_at AS "measuredAt", status,
      result->'details'->'stats' AS stats,
      jsonb_path_query_array(COALESCE(result->'details'->'trace','[]'::jsonb), '$[0 to 31]') AS trace
    FROM jobs WHERE project_id=$1 AND environment_id=$2 AND engine='ws-scenario'
      AND status IN ('passed','blocked') AND updated_at>now()-interval '24 hours'
      AND result->'details'->>'scenario'=input->>'scenario'
    ORDER BY input->>'scenario', updated_at DESC LIMIT 12`, [projectId, environmentId]);
  return rows;
}

/** Bounded history for one incident: the incident, its recent occurrences and sibling incidents on the same probe. */
export async function incidentHistory(db: Q, projectId: string, incidentId: string) {
  const incident = (await db.query('SELECT id,probe_key,location,defect_class,device_profile,severity,status,title,occurrence_count,reopen_count,first_seen_at,last_seen_at,resolution FROM incidents WHERE id=$1 AND project_id=$2', [incidentId, projectId])).rows[0];
  if (!incident) return [];
  const siblings = incident.probe_key ? (await db.query('SELECT id,location,defect_class,device_profile,severity,status,title,occurrence_count,last_seen_at,resolution FROM incidents WHERE project_id=$1 AND probe_key=$2 AND id<>$3 ORDER BY last_seen_at DESC LIMIT 10', [projectId, incident.probe_key, incidentId])).rows : [];
  const occurrences = (await db.query('SELECT job_id,seen_at,summary FROM incident_occurrences WHERE incident_id=$1 ORDER BY seen_at DESC LIMIT 20', [incidentId])).rows;
  const shape = (i: any) => ({id: i.id, location: i.location, defectClass: i.defect_class, deviceProfile: i.device_profile, severity: i.severity, status: i.status, title: i.title, occurrences: i.occurrence_count,
    lastSeen: i.last_seen_at, dismissal: i.status === 'dismissed' ? {reason: i.resolution?.reason, by: i.resolution?.dismissedBy, suppression: i.resolution?.suppression} : undefined});
  return [{...shape(incident), reopenCount: incident.reopen_count, firstSeen: incident.first_seen_at, recentOccurrences: occurrences}, ...siblings.map(shape)];
}

/**
 * Incidents a diagnose job may read: explicit `incidentIds` of the job's project, or the most severe open v2
 * incidents without a grounded diagnosis yet. At most 5. Evidence is redacted and capped before it leaves.
 */
export async function diagnoseInputs(db: Q, job: any) {
  const input = job.input ?? {};
  const max = clamp(input.max, 1, 5, 3);
  const ids: string[] = Array.isArray(input.incidentIds) ? input.incidentIds.filter((x: unknown) => typeof x === 'string' && uuid.test(x)).slice(0, 5) : [];
  const minSeverity = SEVERITY.includes(input.minSeverity) ? SEVERITY.indexOf(input.minSeverity) : 3;
  const surfaces: string[] = Array.isArray(input.surfaces) ? input.surfaces.filter((s: unknown) => typeof s === 'string').slice(0, 7) : [];
  const rows = ids.length
    ? (await db.query(`SELECT i.*, j.engine AS last_engine, j.result->>'summary' AS last_summary, j.updated_at AS last_finished FROM incidents i LEFT JOIN jobs j ON j.id=COALESCE(i.last_job_id,i.job_id)
        WHERE i.project_id=$1 AND i.id=ANY($2::uuid[]) AND i.status NOT IN ('resolved','dismissed') LIMIT $3`, [job.project_id, ids, max])).rows
    : (await db.query(`SELECT i.*, j.engine AS last_engine, j.result->>'summary' AS last_summary, j.updated_at AS last_finished FROM incidents i LEFT JOIN jobs j ON j.id=COALESCE(i.last_job_id,i.job_id)
        WHERE i.project_id=$1 AND i.status NOT IN ('resolved','dismissed') AND i.fingerprint_version=2
          AND array_position(ARRAY['P0','P1','P2','P3'], COALESCE(i.severity,'P2')) <= $2
          AND ($3::text[] = '{}' OR i.surface = ANY($3::text[]))
          AND NOT EXISTS (SELECT 1 FROM incident_diagnoses d WHERE d.incident_id=i.id AND d.status='grounded')
        ORDER BY array_position(ARRAY['P0','P1','P2','P3'], COALESCE(i.severity,'P2')), i.occurrence_count DESC, i.last_seen_at DESC LIMIT $4`,
        [job.project_id, minSeverity + 1, surfaces, max])).rows;
  const incidents = [];
  const logArtifacts = rows.length ? (await db.query("SELECT DISTINCT ON (job_id) id, job_id FROM artifacts WHERE job_id=ANY($1::uuid[]) AND name='correlated-logs.txt' AND status='available' ORDER BY job_id, created_at DESC",
    [rows.map(r => r.last_job_id ?? r.job_id).filter(Boolean)])).rows : [];
  const logsByJob = new Map(logArtifacts.map(a => [a.job_id, a.id]));
  for (const r of rows)
    incidents.push({
      id: r.id, title: redact(r.title), severity: r.severity ?? 'P2', status: r.status, surface: r.surface ?? 'legacy', location: r.location ?? '-', deviceProfile: r.device_profile ?? 'any',
      defectClass: r.defect_class ?? 'legacy', signature: r.signature ? redact(r.signature) : null, occurrences: r.occurrence_count,
      firstSeen: r.first_seen_at, lastSeen: r.last_seen_at, lastJobId: r.last_job_id ?? r.job_id, lastJobEngine: r.last_engine ?? null,
      lastJobSummary: r.last_summary ? redact(String(r.last_summary)).slice(0, 500) : null, lastJobFinished: r.last_finished,
      details: redact(JSON.stringify(r.details ?? {})).slice(0, 4000),
      correlatedLogsArtifactId: logsByJob.get(r.last_job_id ?? r.job_id) ?? null,
      history: await incidentHistory(db, job.project_id, r.id),
    });
  return {incidents};
}

/** The web child's screenshot naming: `shot-<deviceProfile>-<slug(location)>.png` (artifact names are sanitized). */
const slug = (s: string) => s.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'root';
const artifactName = (s: string) => s.replace(/[^a-zA-Z0-9._-]/g, '_');
export const shotName = (deviceProfile: string, location: string) => artifactName(`shot-${deviceProfile}-${slug(location)}.png`);
const SURFACE: Record<string, string> = {web: 'web', 'flutter-test': 'flutter', 'mobile-flow': 'android', 'mobile-explore': 'android', 'api-coverage': 'api'};

/**
 * Screenshots a ux-review job may read. Source jobs come from `sourceJobIds` (same project) or the latest
 * finished job per source engine in the job's environment. Each image is mapped to its probe (surface, location,
 * device profile) through the source job's own assertions; unmapped images are not offered. Cached conclusive
 * verdicts (same sha256 and rubric, ≤30 days) are returned so they are not reviewed again.
 */
export async function uxInputs(db: Q, job: any) {
  const input = job.input ?? {};
  const maxImages = clamp(input.maxImages, 1, 24, 12);
  const engines: string[] = (Array.isArray(input.sourceEngines) ? input.sourceEngines : ['web', 'flutter-test', 'mobile-explore']).filter((e: string) => e in SURFACE);
  const explicit: string[] = Array.isArray(input.sourceJobIds) ? input.sourceJobIds.filter((x: unknown) => typeof x === 'string' && uuid.test(x)).slice(0, 5) : [];
  // `sourceTarget`: only jobs of this target, so asking for the shop never judges the pages of an administrator.
  const sourceTarget = typeof input.sourceTarget === 'string' ? input.sourceTarget : null;
  const sources = explicit.length
    ? (await db.query("SELECT id,engine,result->'details'->'capturedScreens' AS captured_screens FROM jobs WHERE project_id=$1 AND id=ANY($2::uuid[]) AND engine=ANY($3) AND status IN ('passed','failed')", [job.project_id, explicit, Object.keys(SURFACE)])).rows
    // Per engine: among the 5 most recent finished jobs with screenshots, the one with the most (a full route matrix
    // beats a short explorer run), newest first on ties.
    : (await db.query(`SELECT DISTINCT ON (engine) id, engine, captured_screens FROM (
          SELECT j.id, j.engine, j.result->'details'->'capturedScreens' AS captured_screens, j.created_at,
                 (SELECT count(*) FROM artifacts a WHERE a.job_id=j.id AND a.name LIKE 'shot-%' AND a.status='available') AS shots,
                 row_number() OVER (PARTITION BY j.engine ORDER BY j.created_at DESC) AS recency
          FROM jobs j WHERE j.project_id=$1 AND j.engine=ANY($2) AND j.status IN ('passed','failed') AND j.environment_id IS NOT DISTINCT FROM $3 AND ($4::text IS NULL OR j.target_id=$4)
            AND EXISTS (SELECT 1 FROM artifacts a WHERE a.job_id=j.id AND a.name LIKE 'shot-%' AND a.status='available')) c
        WHERE recency <= 5 ORDER BY engine, shots DESC, created_at DESC`, [job.project_id, engines, job.environment_id, sourceTarget])).rows;
  const locations: string[] | undefined = Array.isArray(input.locations) ? input.locations.filter((l: unknown) => typeof l === 'string').slice(0, 100) : undefined;
  const all: any[] = [];
  for (const source of sources) {
    const probes = (await db.query("SELECT DISTINCT details->'probe'->>'location' AS location, details->'probe'->>'deviceProfile' AS profile FROM job_assertions WHERE job_id=$1", [source.id])).rows;
    const byName = new Map<string, {location: string; deviceProfile: string; imeShown?: boolean; displayMode?: string}>();
    for (const p of probes) if (p.location && p.profile) byName.set(shotName(p.profile, p.location), {location: p.location, deviceProfile: p.profile});
    // M6: `mobile-explore` records every clean/interesting screenshot in `details.capturedScreens` (zero-false-passes means clean screens do not emit assertions).
    if (Array.isArray(source.captured_screens)) {
      for (const s of source.captured_screens.slice(0, 60)) {
        if (typeof s?.artifactName !== 'string' || typeof s?.route !== 'string' || typeof s?.deviceProfile !== 'string') continue;
        const cleanName = artifactName(s.artifactName);
        if (!byName.has(cleanName)) {
          byName.set(cleanName, {
            location: s.route.slice(0, 200),
            deviceProfile: s.deviceProfile.slice(0, 80),
            ...(typeof s.imeShown === 'boolean' ? {imeShown: s.imeShown} : {}),
            ...(typeof s.displayMode === 'string' ? {displayMode: s.displayMode.slice(0, 60)} : {}),
          });
        }
      }
    }
    const shots = (await db.query("SELECT id,name,sha256,size FROM artifacts WHERE job_id=$1 AND status='available' AND name LIKE 'shot-%' AND name ~ '\\.png$' ORDER BY name", [source.id])).rows;
    for (const a of shots) {
      const probe = byName.get(a.name);
      if (!probe || (locations && !locations.includes(probe.location)) || Number(a.size) > 8 * 1024 * 1024) continue;
      all.push({artifactId: a.id, name: a.name, sha256: a.sha256, size: Number(a.size), surface: SURFACE[source.engine], ...probe, sourceJobId: source.id, sourceEngine: source.engine});
    }
  }
  const unique = [...new Map(all.map(i => [i.sha256, i])).values()];
  const cache = unique.length ? (await db.query("SELECT sha256, verdict, model FROM ux_reviews WHERE project_id=$1 AND rubric_version=$2 AND sha256=ANY($3) AND reviewed_at > now() - interval '30 days'",
    [job.project_id, UX_RUBRIC_VERSION, unique.map(i => i.sha256)])).rows : [];
  const cached = new Map(cache.map(c => [c.sha256, {verdict: c.verdict, model: c.model}]));
  // Unreviewed images first, round-robin across locations so one route cannot use the whole budget.
  const fresh = unique.filter(i => !cached.has(i.sha256));
  const byLocation = new Map<string, any[]>();
  for (const i of fresh) byLocation.set(`${i.surface}:${i.location}`, [...(byLocation.get(`${i.surface}:${i.location}`) ?? []), i]);
  // Within a location, alternate device families (the part before '@') so a small budget still spans phones, foldables and tablets.
  for (const [key, list] of byLocation) {
    const families = new Map<string, any[]>();
    for (const i of list) families.set(i.deviceProfile.split('@')[0], [...(families.get(i.deviceProfile.split('@')[0]) ?? []), i]);
    const mixed: any[] = [];
    for (let k = 0; mixed.length < list.length; k++) for (const f of families.values()) if (f[k]) mixed.push(f[k]);
    byLocation.set(key, mixed);
  }
  const picked: any[] = [];
  for (let round = 0; picked.length < maxImages && [...byLocation.values()].some(l => l.length > round); round++)
    for (const list of byLocation.values()) if (list[round] && picked.length < maxImages) picked.push(list[round]);
  const reused = unique.filter(i => cached.has(i.sha256)).slice(0, 100);
  return {images: [...picked, ...reused].map(i => ({...i, cached: cached.get(i.sha256) ?? null})), maxImages, available: unique.length, sources: sources.map(s => ({id: s.id, engine: s.engine}))};
}

/** Store grounded diagnoses: only for incidents that were part of this job's lease. Never changes incident status. */
export async function recordDiagnoses(c: pg.PoolClient, job: any, clean: any) {
  const leased = (await c.query("SELECT data FROM job_events WHERE job_id=$1 AND kind='diagnose_inputs' ORDER BY id DESC LIMIT 1", [job.id])).rows[0]?.data?.incidentIds ?? [];
  let stored = 0, refused = 0;
  for (const raw of Array.isArray(clean.details?.diagnoses) ? clean.details.diagnoses.slice(0, 5) : []) {
    const parsed = groundedDiagnosisSchema.safeParse(raw);
    if (!parsed.success || !leased.includes(parsed.data.incidentId)) {
      refused++;
      continue;
    }
    const d = parsed.data;
    const owned = await c.query('SELECT 1 FROM incidents WHERE id=$1 AND project_id=$2', [d.incidentId, job.project_id]);
    if (!owned.rowCount) {
      refused++;
      continue;
    }
    const r = (s: string) => redact(s);
    await c.query(
      `INSERT INTO incident_diagnoses(id,incident_id,job_id,status,verdict,confidence,summary,root_cause,suggested_fix,citations,rejected_citations,log_quotes,invariant,model,metrics)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT (incident_id,job_id) DO NOTHING`,
      [crypto.randomUUID(), d.incidentId, job.id, d.status, d.verdict, d.confidence ?? null, r(d.summary), r(d.rootCause), r(d.suggestedFix),
        JSON.stringify(d.citations.map(x => ({...x, quote: r(x.quote)}))), JSON.stringify(d.rejectedCitations), JSON.stringify(d.logQuotes.map(r)), d.invariant ?? null, d.model ?? null,
        {toolCalls: d.toolCalls, turns: d.turns, correlatedLogLines: d.correlatedLogLines, error: d.error ? r(d.error) : undefined}],
    );
    stored++;
  }
  await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'diagnoses_recorded',$2)", [job.id, {stored, refused}]);
}

/** Cache conclusive vision verdicts for screenshots that were part of this job's lease. */
export async function recordUxReviews(c: pg.PoolClient, job: any, clean: any) {
  const leased: string[] = (await c.query("SELECT data FROM job_events WHERE job_id=$1 AND kind='ux_inputs' ORDER BY id DESC LIMIT 1", [job.id])).rows[0]?.data?.sha256 ?? [];
  let stored = 0;
  for (const r of Array.isArray(clean.details?.reviews) ? clean.details.reviews.slice(0, 100) : []) {
    if (!r?.conclusive || r.cached || typeof r.sha256 !== 'string' || !leased.includes(r.sha256)) continue;
    const verdict = {confirmed: Array.isArray(r.confirmed) ? r.confirmed.slice(0, 5) : [], rejected: Number(r.rejected) || 0};
    await c.query(`INSERT INTO ux_reviews(sha256,project_id,rubric_version,verdict,model,job_id) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT (sha256,project_id,rubric_version) DO UPDATE SET verdict=excluded.verdict, model=excluded.model, job_id=excluded.job_id, reviewed_at=now()`,
      [r.sha256, job.project_id, UX_RUBRIC_VERSION, JSON.parse(redact(JSON.stringify(verdict))), typeof r.model === 'string' ? r.model.slice(0, 120) : null, job.id]);
    stored++;
  }
  await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'ux_reviews_recorded',$2)", [job.id, {stored}]);
}

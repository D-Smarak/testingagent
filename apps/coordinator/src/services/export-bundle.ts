import zlib from 'node:zlib';
import {Readable} from 'node:stream';
import {GetObjectCommand, type S3Client} from '@aws-sdk/client-s3';
import {
  EXPORT_LIMITS, exportRedact, exportRedactDeep, findingMarkdown, indexMarkdown, logExcerpt, runMarkdown, safeName,
  type BundleFile, type ExportFilter, type IndexItem, type OmittedFile,
} from '../../../../packages/contracts/src/export-bundle.ts';

/**
 * D-42 export bundles: single finding, single run, and batch archives (tar.gz, built as a stream, one item in memory
 * at a time). Reads only what TestingAgent already stored (database rows and evidence objects); never calls a model,
 * never reads staging directly. Every text passes `exportRedact`; JSON passes `exportRedactDeep`.
 */

type Q = {query: (sql: string, params?: any[]) => Promise<{rows: any[]; rowCount?: number | null}>};
export type Entry = {path: string; data: Buffer; mtime?: Date};
/** Reads an evidence object. `tail` reads only the last `maxBytes` (logs); otherwise null when the object is larger. */
export type ObjectReader = (key: string, opts: {maxBytes: number; tail?: boolean}) => Promise<Buffer | null>;
export type Budget = {remaining: number};
/** `listOnly`: list the screenshots a full bundle would carry without reading them (summary-only reads). */
export type BuildOptions = {includeScreenshots: boolean; includeLogs: boolean; budget: Budget; listOnly?: boolean};
export type ItemBundle = {kind: 'finding' | 'run'; id: string; title: string; severity: string | null; dataClass: 0 | 1; folder: string; entries: Entry[]; files: BundleFile[]; omitted: OmittedFile[]};

/* ---------- tar (ustar) + gzip, streamed ---------- */

function octal(n: number, len: number) {
  return n.toString(8).padStart(len - 1, '0') + '\0';
}

/** One 512-byte ustar header. Names over 100 bytes use the 155-byte prefix field; longer names are refused. */
export function tarHeader(name: string, size: number, mtime = new Date(), mode = 0o644): Buffer {
  const h = Buffer.alloc(512, 0);
  let base = name, prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 155);
    if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw Error('Archive path too long: ' + name.slice(0, 80));
    prefix = name.slice(0, cut);
    base = name.slice(cut + 1);
  }
  h.write(base, 0, 100, 'utf8');
  h.write(octal(mode, 8), 100, 8, 'ascii');
  h.write(octal(0, 8), 108, 8, 'ascii');
  h.write(octal(0, 8), 116, 8, 'ascii');
  h.write(octal(size, 12), 124, 12, 'ascii');
  h.write(octal(Math.floor(mtime.getTime() / 1000), 12), 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write('0', 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write('testingagent', 265, 32, 'ascii');
  h.write('testingagent', 297, 32, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + ' ', 148, 8, 'ascii');
  return h;
}

/** Validate an archive-relative path: no absolute paths, no `..`, no empty segments. */
export function assertRelativePath(p: string) {
  if (!p || p.startsWith('/') || p.includes('\\') || p.split('/').some(s => !s || s === '.' || s === '..')) throw Error('Invalid bundle path: ' + p.slice(0, 80));
}

export async function* tarChunks(entries: AsyncIterable<Entry> | Iterable<Entry>): AsyncGenerator<Buffer> {
  for await (const e of entries) {
    assertRelativePath(e.path);
    yield tarHeader(e.path, e.data.length, e.mtime);
    yield e.data;
    const pad = (512 - (e.data.length % 512)) % 512;
    if (pad) yield Buffer.alloc(pad, 0);
  }
  yield Buffer.alloc(1024, 0);
}

export function tarGzStream(entries: AsyncIterable<Entry> | Iterable<Entry>): Readable {
  const gz = zlib.createGzip({level: 6});
  const src = Readable.from(tarChunks(entries));
  src.on('error', e => gz.destroy(e));
  return src.pipe(gz);
}

/* ---------- evidence reading ---------- */

export function s3Reader(s3: S3Client, bucket: string): ObjectReader {
  return async (key, {maxBytes, tail}) => {
    try {
      const obj = await s3.send(new GetObjectCommand({Bucket: bucket, Key: key, ...(tail ? {Range: `bytes=-${maxBytes}`} : {})}));
      const body: any = obj.Body;
      if (!body) return null;
      if (!tail && Number(obj.ContentLength ?? 0) > maxBytes) { body.destroy?.(); return null; }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const c of body) {
        const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
        total += b.length;
        if (total > maxBytes) { body.destroy?.(); return tail ? Buffer.concat(chunks) : null; }
        chunks.push(b);
      }
      return Buffer.concat(chunks);
    } catch {
      return null;
    }
  };
}

const TRACE_FILES = ['explore-trace.json', 'mobile-explore.json', 'android-flow.json', 'outcome.json', 'ux-review.json', 'decision-cards.json',
  'accessibility-audit.json', 'temporal-invariants.json', 'replay-journey.yaml', 'replay_journey_test.dart'];
const IMAGE = /\.(png|jpe?g|webp)$/i;
const LOG = /(\.log|\.txt|logcat[^/]*|correlated-logs[^/]*)$/i;

const json = (v: unknown) => Buffer.from(JSON.stringify(v, null, 2) + '\n');

/** Evidence of one job into `<folder>/screenshots|trace|logs`. Screenshots are filtered by `pickShots`. */
async function jobEvidence(db: Q, read: ObjectReader, jobId: string | null, folder: string, opts: BuildOptions & {pickShots: (images: any[]) => any[]; withSteps: boolean},
  out: {entries: Entry[]; files: BundleFile[]; omitted: OmittedFile[]}, itemBudget: Budget) {
  if (!jobId) return;
  const artifacts = (await db.query("SELECT id,name,mime,size,object_key,created_at FROM artifacts WHERE job_id=$1 AND status='available' ORDER BY created_at", [jobId])).rows;
  const add = (path: string, kind: BundleFile['kind'], data: Buffer) => {
    out.entries.push({path: `${folder}/${path}`, data});
    out.files.push({path, kind, bytes: data.length});
  };
  if (opts.withSteps) {
    const events = (await db.query('SELECT kind,data,created_at FROM job_events WHERE job_id=$1 ORDER BY id LIMIT $2', [jobId, EXPORT_LIMITS.maxSteps])).rows;
    if (events.length) add('trace/steps.json', 'steps', json(exportRedactDeep(events)));
  }
  const used = new Set<string>();
  for (const a of artifacts) {
    const name = String(a.name);
    if (!TRACE_FILES.includes(name)) continue;
    used.add(a.id);
    if (Number(a.size) > EXPORT_LIMITS.maxTraceBytes) { out.omitted.push({name, reason: `trace larger than ${EXPORT_LIMITS.maxTraceBytes / 1024 ** 2} MB; open it from the dashboard`}); continue; }
    const buf = await read(a.object_key, {maxBytes: EXPORT_LIMITS.maxTraceBytes});
    if (!buf) { out.omitted.push({name, reason: 'could not be read from evidence storage'}); continue; }
    let data: Buffer;
    if (name.endsWith('.json')) {
      try { data = json(exportRedactDeep(JSON.parse(buf.toString('utf8')))); } catch { data = Buffer.from(exportRedact(buf.toString('utf8'))); }
    } else data = Buffer.from(exportRedact(buf.toString('utf8')));
    add(`trace/${safeName(name, 80)}`, 'trace', data);
  }
  const logs = artifacts.filter(a => !used.has(a.id) && LOG.test(String(a.name)) && !IMAGE.test(String(a.name)));
  for (const a of logs) {
    used.add(a.id);
    if (!opts.includeLogs) { out.omitted.push({name: a.name, reason: 'logs were not selected for this export'}); continue; }
    const buf = await read(a.object_key, {maxBytes: EXPORT_LIMITS.maxLogReadBytes, tail: true});
    if (!buf) { out.omitted.push({name: a.name, reason: 'could not be read from evidence storage'}); continue; }
    const excerpt = logExcerpt(buf.toString('utf8'));
    if (excerpt) add(`logs/${safeName(a.name, 80)}${/\.(txt|log)$/i.test(a.name) ? '' : '.txt'}`, 'log', Buffer.from(excerpt));
  }
  const images = artifacts.filter(a => IMAGE.test(String(a.name)));
  const chosen = opts.includeScreenshots ? opts.pickShots(images) : [];
  const chosenIds = new Set(chosen.map(a => a.id));
  for (const a of images) used.add(a.id);
  if (!opts.includeScreenshots && images.length) out.omitted.push({name: `${images.length} screenshot(s)`, reason: 'screenshots were not selected for this export'});
  else if (images.length > chosen.length) out.omitted.push({name: `${images.length - chosen.length} other screenshot(s)`, reason: 'not of this screen, or over the per-item limit; see the run bundle or dashboard'});
  let n = 0;
  for (const a of images.filter(i => chosenIds.has(i.id))) {
    const size = Number(a.size);
    if (size > EXPORT_LIMITS.maxShotBytes) { out.omitted.push({name: a.name, reason: 'screenshot larger than 4 MB'}); continue; }
    if (size > itemBudget.remaining || size > opts.budget.remaining) { out.omitted.push({name: a.name, reason: 'export size limit reached'}); continue; }
    if (opts.listOnly) {
      itemBudget.remaining -= size;
      out.files.push({path: `screenshots/${String(++n).padStart(2, '0')}-${safeName(a.name, 70)}`, kind: 'screenshot', bytes: size});
      continue;
    }
    const buf = await read(a.object_key, {maxBytes: EXPORT_LIMITS.maxShotBytes});
    if (!buf) { out.omitted.push({name: a.name, reason: 'could not be read from evidence storage'}); continue; }
    itemBudget.remaining -= buf.length;
    opts.budget.remaining -= buf.length;
    add(`screenshots/${String(++n).padStart(2, '0')}-${safeName(a.name, 70)}`, 'screenshot', buf);
  }
  for (const a of artifacts) if (!used.has(a.id)) out.omitted.push({name: a.name, reason: 'binary or raw file; open it from the dashboard run page'});
}

/** Screen slug used in screenshot names (same rule as GET /api/v1/incidents/:id). */
function locationSlug(loc: unknown) {
  const l = String(loc ?? '').trim();
  return !l || l === '/' ? 'root' : l.replace(/^\/+/, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
}

export async function dataClassOf(db: Q, jobId: string | null): Promise<0 | 1> {
  if (!jobId) return 0;
  const r = (await db.query(`SELECT j.data_class, e.kind AS env_kind FROM jobs j LEFT JOIN environments e ON e.id=j.environment_id WHERE j.id=$1`, [jobId])).rows[0];
  if (!r) return 0;
  return Number(r.data_class) === 1 || ['staging', 'production'].includes(String(r.env_kind ?? '')) ? 1 : 0;
}

export async function buildFindingItem(db: Q, read: ObjectReader, incidentId: string, opts: BuildOptions, parent = 'findings'): Promise<ItemBundle> {
  const inc = (await db.query('SELECT i.*, p.name AS project_name FROM incidents i LEFT JOIN projects p ON p.id=i.project_id WHERE i.id=$1', [incidentId])).rows[0];
  if (!inc) throw Object.assign(Error('Unknown finding'), {statusCode: 404});
  const jobId: string | null = inc.last_job_id ?? inc.job_id ?? null;
  const [diagnoses, cards, occurrences, job] = await Promise.all([
    db.query(`SELECT status,verdict,confidence,summary,root_cause,suggested_fix,citations,log_quotes,model,created_at FROM incident_diagnoses WHERE incident_id=$1 ORDER BY (status='grounded') DESC, created_at DESC LIMIT 3`, [incidentId]),
    db.query('SELECT title,route,summary,minimal_steps,status FROM decision_cards WHERE created_incident_id=$1 ORDER BY created_at DESC LIMIT 3', [incidentId]),
    db.query('SELECT job_id,seen_at,summary FROM incident_occurrences WHERE incident_id=$1 ORDER BY id DESC LIMIT 20', [incidentId]),
    jobId ? db.query("SELECT id,engine,status,device_id,lane,result->>'summary' AS summary,created_at FROM jobs WHERE id=$1", [jobId]) : Promise.resolve({rows: [] as any[]}),
  ]);
  const dataClass = await dataClassOf(db, jobId);
  const title = exportRedact(inc.title ?? 'Finding');
  const folder = `${parent}/${safeName(inc.severity ?? 'P-', 3)}-${String(inc.id).slice(0, 8)}-${safeName(title, 40)}`;
  const out = {entries: [] as Entry[], files: [] as BundleFile[], omitted: [] as OmittedFile[]};
  const slug = locationSlug(inc.location), profile = String(inc.device_profile ?? '').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
  await jobEvidence(db, read, jobId, folder, {
    ...opts, withSteps: false,
    pickShots: images => {
      const onScreen = images.filter(a => String(a.name).toLowerCase().includes(slug));
      const rank = (a: any) => (String(a.name).toLowerCase().startsWith('ux-') ? 0 : 1) + (profile && String(a.name).toLowerCase().includes(profile) ? 0 : 2);
      return [...onScreen].sort((a, b) => rank(a) - rank(b)).slice(0, EXPORT_LIMITS.findingShots);
    },
  }, out, {remaining: EXPORT_LIMITS.itemBytes});
  const d = diagnoses.rows[0];
  const diagnosis = d ? {
    status: d.status, confidence: d.confidence, summary: d.summary ?? '',
    rootCause: d.status === 'grounded' ? d.root_cause ?? '' : '', suggestedFix: d.status === 'grounded' ? d.suggested_fix ?? '' : '',
    citations: Array.isArray(d.citations) ? d.citations.map((c: any) => ({repo: c.repo, file: String(c.file), line: c.line})) : [],
    logQuotes: Array.isArray(d.log_quotes) ? d.log_quotes.map(String) : [],
  } : null;
  const steps: string[] = (cards.rows.find(c => Array.isArray(c.minimal_steps) && c.minimal_steps.length)?.minimal_steps ?? []).map(String);
  const record = exportRedactDeep({
    kind: 'finding', exportedAt: new Date().toISOString(), dataClass,
    finding: {
      id: inc.id, project: inc.project_name, title: inc.title, severity: inc.severity, status: inc.status, surface: inc.surface, location: inc.location,
      deviceProfile: inc.device_profile, defectClass: inc.defect_class, classification: inc.classification, triageAction: inc.triage_action,
      occurrences: inc.occurrence_count, evidenceLevel: inc.evidence_level, kanbanStage: inc.kanban_stage, firstSeen: inc.first_seen_at, lastSeen: inc.last_seen_at,
      fingerprint: inc.fingerprint, details: inc.details,
    },
    sourceJob: job.rows[0] ?? null, diagnoses: diagnoses.rows, decisionCards: cards.rows, occurrences: occurrences.rows,
    files: out.files, omitted: out.omitted,
  });
  const jsonBuf = json(record);
  const md = findingMarkdown({
    id: inc.id, title: inc.title, severity: inc.severity, status: inc.status, surface: inc.surface, location: inc.location, deviceProfile: inc.device_profile,
    defectClass: inc.defect_class, classification: inc.classification, occurrences: inc.occurrence_count, firstSeen: iso(inc.first_seen_at), lastSeen: iso(inc.last_seen_at),
    project: inc.project_name, dataClass, sourceJob: job.rows[0] ? {id: job.rows[0].id, engine: job.rows[0].engine, status: job.rows[0].status, summary: job.rows[0].summary} : null,
    diagnosis, steps,
  }, [{path: 'finding.json', kind: 'json', bytes: jsonBuf.length}, ...out.files], out.omitted);
  const head = [{path: `${folder}/summary.md`, data: Buffer.from(md)}, {path: `${folder}/finding.json`, data: jsonBuf}];
  return {kind: 'finding', id: inc.id, title, severity: inc.severity ?? null, dataClass, folder, entries: [...head, ...out.entries],
    files: [{path: 'summary.md', kind: 'summary', bytes: md.length}, {path: 'finding.json', kind: 'json', bytes: jsonBuf.length}, ...out.files], omitted: out.omitted};
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));

export async function buildRunItem(db: Q, read: ObjectReader, jobId: string, opts: BuildOptions, parent = 'runs'): Promise<ItemBundle> {
  const job = (await db.query('SELECT j.*, p.name AS project_name FROM jobs j LEFT JOIN projects p ON p.id=j.project_id WHERE j.id=$1', [jobId])).rows[0];
  if (!job) throw Object.assign(Error('Unknown run'), {statusCode: 404});
  const [incidents, assertions] = await Promise.all([
    db.query('SELECT id,title,severity,status,location,surface,defect_class FROM incidents WHERE job_id=$1 OR last_job_id=$1 ORDER BY severity NULLS LAST, updated_at DESC LIMIT 100', [jobId]),
    db.query("SELECT probe_key,status,details FROM job_assertions WHERE job_id=$1 AND status='failed' ORDER BY id LIMIT 200", [jobId]),
  ]);
  const dataClass = await dataClassOf(db, jobId);
  const title = `${job.engine} run ${String(job.id).slice(0, 8)} (${job.status})`;
  const folder = `${parent}/${String(job.id).slice(0, 8)}-${safeName(job.engine, 30)}`;
  const out = {entries: [] as Entry[], files: [] as BundleFile[], omitted: [] as OmittedFile[]};
  await jobEvidence(db, read, jobId, folder, {...opts, withSteps: true, pickShots: images => images.slice(0, EXPORT_LIMITS.runShots)}, out, {remaining: EXPORT_LIMITS.itemBytes});
  let result: unknown = job.result;
  if (JSON.stringify(result ?? null).length > 1024 ** 2) result = {summary: job.result?.summary, note: 'result details over 1 MB were left out; see trace/ and the dashboard'};
  const record = exportRedactDeep({
    kind: 'run', exportedAt: new Date().toISOString(), dataClass,
    run: {id: job.id, project: job.project_name, engine: job.engine, status: job.status, device: job.device_id, lane: job.lane, surface: job.surface,
      attempts: job.attempts, createdAt: job.created_at, updatedAt: job.updated_at, input: job.input, result},
    incidents: incidents.rows, failedAssertions: assertions.rows, files: out.files, omitted: out.omitted,
  });
  const jsonBuf = json(record);
  const md = runMarkdown({
    id: job.id, engine: job.engine, status: job.status, project: job.project_name, device: job.device_id, lane: job.lane, dataClass,
    createdAt: iso(job.created_at), updatedAt: iso(job.updated_at), summary: job.result?.summary ?? null,
    incidents: incidents.rows.map(i => ({id: i.id, title: i.title, severity: i.severity, location: i.location})),
    failedChecks: assertions.rows.map(a => `${a.probe_key}${a.details?.probe?.defectClass ? ` (${a.details.probe.defectClass})` : ''}`),
  }, [{path: 'run.json', kind: 'json', bytes: jsonBuf.length}, ...out.files], out.omitted);
  const head = [{path: `${folder}/summary.md`, data: Buffer.from(md)}, {path: `${folder}/run.json`, data: jsonBuf}];
  return {kind: 'run', id: job.id, title: exportRedact(title), severity: null, dataClass, folder, entries: [...head, ...out.entries],
    files: [{path: 'summary.md', kind: 'summary', bytes: md.length}, {path: 'run.json', kind: 'json', bytes: jsonBuf.length}, ...out.files], omitted: out.omitted};
}

/* ---------- selection ---------- */

export type Resolved = {incidentIds: string[]; jobIds: string[]; truncated: number};

/** Resolve explicit ids plus an optional filter into at most `maxItems` ids. A filter matches findings; `jobId` also adds that run. */
export async function resolveSelection(db: Q, sel: {incidentIds?: string[]; jobIds?: string[]; filter?: ExportFilter}): Promise<Resolved> {
  const incidentIds = [...new Set(sel.incidentIds ?? [])], jobIds = [...new Set(sel.jobIds ?? [])];
  const f = sel.filter;
  let matched = 0;
  if (f) {
    if (f.jobId && !jobIds.includes(f.jobId)) jobIds.push(f.jobId);
    const rows = (await db.query(
      `SELECT i.id FROM incidents i
         LEFT JOIN projects p ON p.id=i.project_id
         LEFT JOIN jobs j ON j.id=COALESCE(i.last_job_id,i.job_id)
         LEFT JOIN environments e ON e.id=j.environment_id
       WHERE ($1::text IS NULL OR p.name=$1)
         AND ($2::uuid IS NULL OR i.job_id=$2 OR i.last_job_id=$2)
         AND ($3::text IS NULL OR i.classification=$3)
         AND ($4::text[] IS NULL OR i.severity=ANY($4))
         AND ($5::text[] IS NULL OR i.status=ANY($5))
         AND ($6::int IS NULL OR (CASE WHEN COALESCE(j.data_class,0)=1 OR e.kind IN ('staging','production') THEN 1 ELSE 0 END)=$6)
         AND ($7::timestamptz IS NULL OR COALESCE(i.last_seen_at,i.updated_at)>=$7)
         AND ($8::timestamptz IS NULL OR COALESCE(i.last_seen_at,i.updated_at)<=$8)
       ORDER BY i.severity NULLS LAST, COALESCE(i.last_seen_at,i.updated_at) DESC
       LIMIT ${EXPORT_LIMITS.maxItems * 5}`,
      [f.project ?? null, f.jobId ?? null, f.classification ?? null, f.severity?.length ? f.severity : null, f.status?.length ? f.status : null,
        f.dataClass ?? null, f.since ?? null, f.until ?? null])).rows;
    for (const r of rows) if (!incidentIds.includes(r.id)) { incidentIds.push(r.id); matched++; }
  }
  const total = incidentIds.length + jobIds.length;
  const truncated = Math.max(0, total - EXPORT_LIMITS.maxItems);
  const keepJobs = jobIds.slice(0, EXPORT_LIMITS.maxItems);
  const keepIncidents = incidentIds.slice(0, Math.max(0, EXPORT_LIMITS.maxItems - keepJobs.length));
  void matched;
  return {incidentIds: keepIncidents, jobIds: keepJobs, truncated};
}

/** Source jobs of findings plus the runs themselves: the jobs whose evidence a share may serve. */
export async function evidenceJobIds(db: Q, r: {incidentIds: string[]; jobIds: string[]}): Promise<string[]> {
  const set = new Set(r.jobIds);
  if (r.incidentIds.length) for (const row of (await db.query('SELECT COALESCE(last_job_id,job_id) AS job_id FROM incidents WHERE id=ANY($1::uuid[])', [r.incidentIds])).rows) if (row.job_id) set.add(row.job_id);
  return [...set];
}

/** Highest data class among the jobs behind a selection. */
export async function selectionDataClass(db: Q, jobIds: string[]): Promise<0 | 1> {
  if (!jobIds.length) return 0;
  const r = (await db.query(`SELECT bool_or(COALESCE(j.data_class,0)=1 OR e.kind IN ('staging','production')) AS c1 FROM jobs j LEFT JOIN environments e ON e.id=j.environment_id WHERE j.id=ANY($1::uuid[])`, [jobIds])).rows[0];
  return r?.c1 ? 1 : 0;
}

export const exportStamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/**
 * All entries of an archive: each item's folder, then INDEX.md and index.json at the root. `single` puts one item at the
 * root folder directly (no findings/ or runs/ level). Items that fail to build are listed in the index, not fatal.
 */
export async function* archiveEntries(db: Q, read: ObjectReader, r: Resolved, opts: {includeScreenshots: boolean; includeLogs: boolean; label?: string; filter?: ExportFilter; root: string},
  onItem?: (item: ItemBundle) => void): AsyncGenerator<Entry> {
  const budget: Budget = {remaining: EXPORT_LIMITS.archiveBytes};
  const items: IndexItem[] = [];
  const failures: {kind: string; id: string; error: string}[] = [];
  const build = async function* (kind: 'finding' | 'run', id: string) {
    try {
      const item = kind === 'finding'
        ? await buildFindingItem(db, read, id, {...opts, budget})
        : await buildRunItem(db, read, id, {...opts, budget});
      onItem?.(item);
      items.push({kind, id: item.id, title: item.title, severity: item.severity, dataClass: item.dataClass, folder: item.folder, files: item.files.length, omitted: item.omitted.length});
      for (const e of item.entries) yield {...e, path: `${opts.root}/${e.path}`};
    } catch (e: any) {
      failures.push({kind, id, error: exportRedact(e?.message ?? String(e)).slice(0, 200)});
    }
  };
  for (const id of r.incidentIds) yield* build('finding', id);
  for (const id of r.jobIds) yield* build('run', id);
  const generatedAt = new Date().toISOString();
  yield {path: `${opts.root}/INDEX.md`, data: Buffer.from(indexMarkdown({label: opts.label, generatedAt, filter: opts.filter, items, truncated: r.truncated})
    + (failures.length ? `\n## Could not export\n\n${failures.map(f => `- ${f.kind} \`${f.id}\`: ${f.error}`).join('\n')}\n` : ''))};
  yield {path: `${opts.root}/index.json`, data: json(exportRedactDeep({generatedAt, label: opts.label ?? null, filter: opts.filter ?? null, truncated: r.truncated,
    dataClass: items.some(i => i.dataClass === 1) ? 1 : 0, items, failures}))};
}

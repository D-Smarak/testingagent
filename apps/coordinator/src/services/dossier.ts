import type pg from 'pg';
import {GetObjectCommand, type S3Client} from '@aws-sdk/client-s3';
import {redact as redactText} from '../config.ts';
import {ANDROID_PACKAGE_ALLOWLIST, ENGINE_POLICY, investigationReportSchema, type InvestigationReport} from '../../../../packages/contracts/src/index.ts';

/**
 * Engineering Bug Dossier: one self-contained view of a project's open findings with their evidence, plus a
 * SARIF 2.1.0 export. Built only from PostgreSQL incidents/jobs/assertions and already-redacted evidence in the
 * artifact store. Nothing is sent anywhere; the caller decides where the files go.
 */
export type DossierIncident = {
  id: string; title: string; severity: string; status: string; surface: string; location: string; deviceProfile: string; defectClass: string;
  signature: string | null; occurrences: number; reopenCount: number; firstSeen: string; lastSeen: string; environment: string | null;
  correlationId: string | null; engine: string | null; evidence: {name: string; sha256: string; size: number; url: string}[]; screenshot?: string;
  lastRunSummary?: string; reproduction?: {command: string; verification: string};
  diagnosis?: DossierDiagnosis;
};
/** Latest read-only diagnosis (grounded preferred). Citations were verified against the real files by the worker. */
export type DossierDiagnosis = {
  status: string; verdict: string; confidence: string | null; summary: string; rootCause: string; suggestedFix: string; invariant: string | null;
  citations: {repo: string; file: string; line: number; quote: string; role: string}[]; rejectedCitations: number; logQuotes: string[]; model: string | null; jobId: string; at: string;
};
export type Dossier = {
  project: {name: string; id: string; stackTags: string[]; invariants: {id: string; statement: string; severity: string}[]};
  generatedAt: string; scope: {environments: {name: string; kind: string; origin: string}[]; productionExecution: boolean; androidAllowlist: string[]};
  coverage: {surface: string; passed: number; failed: number; blocked: number; skipped: number}[];
  engines: {engine: string; lastStatus: string; lastRun: string; runs: number}[];
  screens: {surface: string; locations: number; profiles: number}[];
  incidents: DossierIncident[];
  investigations: DossierInvestigation[];
  dismissed: {count: number; bySource: Record<string, number>};
  resolvedLast30Days: number;
};
type DossierInvestigation = InvestigationReport & {jobId: string; environment: string | null; completedAt: string; evidence: DossierIncident['evidence']};

const SEVERITY_ORDER = ['P0', 'P1', 'P2', 'P3'];
const IMAGE = /\.(png|jpe?g)$/i;

async function screenshot(s3: S3Client, bucket: string, key: string, maxBytes: number) {
  try {
    const obj = await s3.send(new GetObjectCommand({Bucket: bucket, Key: key}));
    if (Number(obj.ContentLength ?? 0) > maxBytes) return undefined;
    const bytes = Buffer.from(await obj.Body!.transformToByteArray());
    return `data:${key.endsWith('.png') ? 'image/png' : 'image/jpeg'};base64,` + bytes.toString('base64');
  } catch {
    return undefined;
  }
}

export async function buildDossier(db: pg.Pool, opts: {project: string; publicUrl: string; s3?: S3Client; bucket?: string; maxScreenshots?: number; days?: number}): Promise<Dossier> {
  const project = (await db.query('SELECT id,name,config FROM projects WHERE name=$1', [opts.project])).rows[0];
  if (!project) throw Object.assign(Error('Unknown project ' + opts.project), {statusCode: 404});
  const days = opts.days ?? 30;
  const envs = (await db.query('SELECT id,name,kind,config FROM environments WHERE project_id=$1 ORDER BY name', [project.id])).rows;
  const envName = new Map(envs.map(e => [e.id, e.name]));
  const execution = (await db.query("SELECT value FROM settings WHERE key='execution'")).rows[0]?.value ?? {};
  const coverage = (await db.query(
    `SELECT a.details->'probe'->>'surface' AS surface, a.status, count(*)::int AS n FROM job_assertions a JOIN jobs j ON j.id=a.job_id
     WHERE j.project_id=$1 AND a.recorded_at > now() - make_interval(days => $2) GROUP BY 1,2`, [project.id, days])).rows;
  const bySurface = new Map<string, any>();
  for (const r of coverage) {
    const row = bySurface.get(r.surface) ?? {surface: r.surface, passed: 0, failed: 0, blocked: 0, skipped: 0};
    row[r.status] = r.n;
    bySurface.set(r.surface, row);
  }
  const engines = (await db.query(
    `SELECT DISTINCT ON (engine) engine, status AS "lastStatus", updated_at AS "lastRun", count(*) OVER (PARTITION BY engine)::int AS runs
     FROM jobs WHERE project_id=$1 AND created_at > now() - make_interval(days => $2) ORDER BY engine, created_at DESC`, [project.id, days])).rows;
  const screens = (await db.query('SELECT surface, count(DISTINCT location)::int AS locations, count(DISTINCT device_profile)::int AS profiles FROM screen_coverage WHERE project_id=$1 GROUP BY surface ORDER BY surface', [project.id])).rows;
  const rows = (await db.query(
    `SELECT i.*, j.engine, j.status AS job_status, j.device_id AS job_device, j.result->>'summary' AS job_summary,
      (j.input->>'mutatingHttp'='true' OR j.input->>'clearState'='true') IS TRUE AS job_input_mutates
     FROM incidents i LEFT JOIN jobs j ON j.id=COALESCE(i.last_job_id,i.job_id)
     WHERE i.project_id=$1 AND i.status NOT IN ('resolved','dismissed') ORDER BY i.last_seen_at DESC`, [project.id])).rows;
  rows.sort((a, b) => (SEVERITY_ORDER.indexOf(a.severity ?? 'P2') - SEVERITY_ORDER.indexOf(b.severity ?? 'P2')) || b.occurrence_count - a.occurrence_count);
  const investigations = (await db.query(
    `SELECT id,environment_id,updated_at,result->'details'->'investigation' AS report FROM jobs
     WHERE project_id=$1 AND engine='investigate' AND status IN ('passed','blocked')
       AND result->'details' ? 'investigation' AND updated_at > now()-make_interval(days => $2)
     ORDER BY updated_at DESC LIMIT 100`, [project.id, days])).rows;
  const jobIds = [...new Set([...rows.map(r => r.last_job_id ?? r.job_id), ...investigations.map(r => r.id)].filter(Boolean))];
  const artifacts = jobIds.length ? (await db.query("SELECT id,job_id,name,sha256,size,object_key FROM artifacts WHERE job_id=ANY($1::uuid[]) AND status='available' ORDER BY created_at", [jobIds])).rows : [];
  const byJob = new Map<string, any[]>();
  for (const a of artifacts) byJob.set(a.job_id, [...(byJob.get(a.job_id) ?? []), a]);
  const diagnosisRows = rows.length ? (await db.query(
    `SELECT DISTINCT ON (incident_id) * FROM incident_diagnoses WHERE incident_id=ANY($1::uuid[])
     ORDER BY incident_id, (status='grounded') DESC, created_at DESC`, [rows.map(r => r.id)])).rows : [];
  const diagnoses = new Map(diagnosisRows.map(d => [d.incident_id, {
    status: d.status, verdict: d.verdict, confidence: d.confidence, summary: redactText(d.summary),
    rootCause: d.status === 'grounded' ? redactText(d.root_cause) : '', suggestedFix: d.status === 'grounded' ? redactText(d.suggested_fix) : '', invariant: d.invariant,
    citations: (d.citations ?? []).map((c: any) => ({repo: c.repo, file: c.file, line: c.line, quote: redactText(c.quote), role: c.role})), rejectedCitations: (d.rejected_citations ?? []).length,
    logQuotes: (d.log_quotes ?? []).map((q: string) => redactText(q)), model: d.model, jobId: d.job_id, at: new Date(d.created_at).toISOString(),
  } satisfies DossierDiagnosis]));
  let shots = 0;
  const incidents: DossierIncident[] = [];
  const localEnvironments = new Set(envs.filter(e => e.kind === 'local').map(e => e.id));
  for (const r of rows) {
    const jobId = r.last_job_id ?? r.job_id;
    const files = byJob.get(jobId) ?? [];
    const incident: DossierIncident = {
      id: r.id, title: redactText(r.title), severity: r.severity ?? 'P2', status: r.status, surface: r.surface ?? 'legacy', location: r.location ?? '-',
      deviceProfile: r.device_profile ?? 'any', defectClass: r.defect_class ?? 'legacy', signature: r.signature ? redactText(r.signature) : null,
      occurrences: r.occurrence_count, reopenCount: r.reopen_count, firstSeen: new Date(r.first_seen_at ?? r.created_at).toISOString(), lastSeen: new Date(r.last_seen_at ?? r.updated_at).toISOString(),
      environment: envName.get(r.environment_id) ?? null, correlationId: jobId ?? null, engine: r.engine ?? null,
      ...(r.job_summary ? {lastRunSummary: redactText(r.job_summary).slice(0, 300)} : {}),
      evidence: files.filter(f => !/^raw-/.test(f.name)).slice(0, 12).map(f => ({name: f.name, sha256: f.sha256, size: Number(f.size), url: `${opts.publicUrl}/api/v1/artifacts/${f.id}`})),
      diagnosis: diagnoses.get(r.id),
    };
    if (jobId && r.probe_key && localEnvironments.has(r.environment_id) && !r.job_device && !r.job_input_mutates &&
        ['passed', 'failed', 'blocked'].includes(r.job_status) && ENGINE_POLICY[r.engine as keyof typeof ENGINE_POLICY] === 'observe')
      incident.reproduction = {command: `testingagent reproduce ${jobId} --wait`,
        verification: 'Verify a passing assertion for this location, profile and defect class in the new job.'};
    // Screenshots only for page/screen findings, matched to the incident's location when the file name allows it.
    if (opts.s3 && opts.bucket && shots < (opts.maxScreenshots ?? 24) && ['web', 'flutter', 'android'].includes(incident.surface)) {
      const slug = incident.location.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
      // Artifact names are sanitized ([a-zA-Z0-9._-]); visual-review findings prefer their annotated image.
      const profile = incident.deviceProfile.replace(/[^a-zA-Z0-9._-]/g, '_');
      const images = files.filter(f => IMAGE.test(f.name) && f.name.includes(slug));
      const image = (incident.defectClass.startsWith('ux-') ? images.find(f => f.name.startsWith('ux-') && f.name.includes(profile)) : undefined)
        ?? images.find(f => f.name.includes(profile)) ?? images[0];
      if (image) {
        incident.screenshot = await screenshot(opts.s3, opts.bucket, image.object_key, 400_000);
        if (incident.screenshot) shots++;
      }
    }
    incidents.push(incident);
  }
  const dismissedRows = (await db.query("SELECT COALESCE(resolution->>'dismissedBy','admin') AS src, count(*)::int AS n FROM incidents WHERE project_id=$1 AND status='dismissed' GROUP BY 1", [project.id])).rows;
  const resolved = (await db.query("SELECT count(*)::int AS n FROM incidents WHERE project_id=$1 AND status='resolved' AND updated_at > now() - interval '30 days'", [project.id])).rows[0].n;
  const config = project.config ?? {};
  return {
    project: {name: project.name, id: project.id, stackTags: config.stackTags ?? [], invariants: (config.invariants ?? []).map((i: any) => ({id: i.id, statement: i.statement, severity: i.severity}))},
    generatedAt: new Date().toISOString(),
    scope: {environments: envs.map(e => ({name: e.name, kind: e.kind, origin: e.config?.origin ?? ''})), productionExecution: execution.productionEnabled === true, androidAllowlist: [...ANDROID_PACKAGE_ALLOWLIST]},
    coverage: [...bySurface.values()].sort((a, b) => a.surface.localeCompare(b.surface)),
    engines: engines.map(e => ({...e, lastRun: new Date(e.lastRun).toISOString()})),
    screens, incidents,
    investigations: investigations.flatMap(row => {
      const parsed = investigationReportSchema.safeParse(row.report);
      if (!parsed.success) return [];
      return [{...parsed.data, jobId: row.id, environment: envName.get(row.environment_id) ?? null,
        completedAt: new Date(row.updated_at).toISOString(),
        evidence: (byJob.get(row.id) ?? []).map(a => ({name: a.name, sha256: a.sha256, size: Number(a.size), url: `${opts.publicUrl}/api/v1/artifacts/${a.id}`}))}];
    }),
    dismissed: {count: dismissedRows.reduce((n, r) => n + r.n, 0), bySource: Object.fromEntries(dismissedRows.map(r => [r.src, r.n]))},
    resolvedLast30Days: resolved,
  };
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]!);

/** Self-contained HTML (inline CSS, embedded screenshots, no scripts, no external requests). */
export function renderDossierHtml(d: Dossier) {
  const counts = SEVERITY_ORDER.map(s => [s, d.incidents.filter(i => i.severity === s).length] as const);
  const card = (i: DossierIncident) => `<details class="inc sev-${esc(i.severity)}"${i.severity === 'P0' || i.severity === 'P1' ? ' open' : ''}>
<summary><span class="sev">${esc(i.severity)}</span> ${esc(i.title)} <span class="meta">${esc(i.surface)} · ${esc(i.deviceProfile)} · ×${i.occurrences}</span></summary>
<dl><dt>Location</dt><dd><code>${esc(i.location)}</code></dd><dt>Defect class</dt><dd>${esc(i.defectClass)}</dd>
<dt>Signature</dt><dd><code>${esc(i.signature ?? '-')}</code></dd><dt>Environment</dt><dd>${esc(i.environment ?? '-')}</dd>
<dt>First / last seen</dt><dd>${esc(i.firstSeen.slice(0, 16).replace('T', ' '))} / ${esc(i.lastSeen.slice(0, 16).replace('T', ' '))} UTC${i.reopenCount ? ` · reopened ${i.reopenCount}×` : ''}</dd>
<dt>Correlation</dt><dd><code>X-TestingAgent-Run: ${esc(i.correlationId ?? '-')}</code> (${esc(i.engine ?? '-')})</dd>
${i.lastRunSummary ? `<dt>Last run</dt><dd>${esc(i.lastRunSummary)}</dd>` : ''}
<dt>Repro</dt><dd>${i.reproduction ? `<code>${esc(i.reproduction.command)}</code>` : `Use the recorded job for engine <code>${esc(i.engine ?? '-')}</code>, location <code>${esc(i.location)}</code> and profile <code>${esc(i.deviceProfile)}</code>.`}</dd>
${i.reproduction ? `<dt>Verify</dt><dd>${esc(i.reproduction.verification)}</dd>` : ''}
<dt>Evidence</dt><dd>${i.evidence.length ? i.evidence.map(e => `<a href="${esc(e.url)}">${esc(e.name)}</a> <small>${esc(e.sha256.slice(0, 12))}…</small>`).join('<br>') : '-'}</dd></dl>
${i.diagnosis ? diagnosisHtml(i.diagnosis) : ''}
${i.screenshot ? `<img alt="Screenshot for ${esc(i.location)}" src="${i.screenshot}">` : ''}</details>`;
  const diagnosisHtml = (g: DossierDiagnosis) => `<div class="diag diag-${esc(g.status)}"><strong>Diagnosis</strong> <span class="meta">${esc(g.status)} · ${esc(g.verdict)}${g.confidence ? ' · ' + esc(g.confidence) + ' confidence' : ''} · ${esc(g.model ?? '-')} · job <code>${esc(g.jobId.slice(0, 8))}</code></span>
<p>${esc(g.summary)}</p>${g.status === 'grounded' && g.rootCause ? `<p><em>Root cause.</em> ${esc(g.rootCause)}</p>` : ''}
${g.citations.length ? `<ul class="cites">${g.citations.map(c => `<li><code>${esc(c.repo)}/${esc(c.file)}:${c.line}</code> <small>${esc(c.role)}</small><br><code class="q">${esc(c.quote)}</code></li>`).join('')}</ul>` : ''}
${g.logQuotes.length ? `<p><em>Correlated logs.</em></p><ul class="cites">${g.logQuotes.map(q => `<li><code class="q">${esc(q)}</code></li>`).join('')}</ul>` : ''}
${g.status === 'grounded' && g.suggestedFix ? `<p><em>Suggested fix (not applied).</em> ${esc(g.suggestedFix)}</p>` : ''}
<p class="meta">${g.citations.length} verified citation(s)${g.rejectedCitations ? `, ${g.rejectedCitations} rejected by grounding` : ''}${g.invariant ? ` · invariant ${esc(g.invariant)}` : ''}. ${g.verdict === 'not-a-bug' ? 'Owner review needed; nothing was dismissed.' : ''}</p></div>`;
  const investigationHtml = (i: DossierInvestigation) => `<details class="inc"><summary>${esc(i.question)} <span class="meta">${esc(i.status)} · ${esc(i.environment ?? '')}</span></summary>
<p class="meta">Job <code>${esc(i.jobId)}</code> · recipe <code>${esc(i.recipe)}</code></p>
<p>Deterministic reproduction <code>${esc(['testingagent investigate', d.project.name, i.question].map((word, n) => n ? "'" + word.replace(/'/g, "'\"'\"'") + "'" : word).join(' '))} --recipe ${esc(i.recipe)} --deterministic-only --wait</code></p>
${i.synthesisReason ? `<p>${esc(i.synthesisReason)}</p>` : ''}
<ul>${i.probes.map(p => `<li>${esc(p.id)} · ${esc(p.status)}${p.reason ? ' · ' + esc(p.reason) : ''}</li>`).join('')}</ul>
${i.claims.map(c => `<p>${esc(c.interpretation)} <small>(${esc(c.confidence)} confidence · ${esc(c.observationIds.join(', '))})</small></p>
<p><em>Verification.</em> ${esc(c.verification)}</p>${c.proposal ? `<p><em>Proposal.</em> ${esc(c.proposal)}</p>` : ''}`).join('')}
<details><summary>Verified observations (${i.observations.length})</summary><ul>${i.observations.map(o =>
    o.kind === 'metric' ? `<li><code>${esc(o.id)}</code> · ${esc(o.label)} · ${esc(o.value)} ${esc(o.unit)}</li>`
      : o.kind === 'source' ? `<li><code>${esc(o.id)}</code> · <code>${esc(o.repo)}/${esc(o.file)}:${o.line}</code> · ${esc(o.quote)}</li>`
        : `<li><code>${esc(o.id)}</code> · ${esc(o.quote)}</li>`).join('')}</ul></details>
${i.boundaries.length ? `<p><strong>Local boundaries</strong></p><ul>${i.boundaries.map(b => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}
${i.references.length ? `<p><strong>External references</strong></p><ul>${i.references.map(r => `<li>${esc(r.scope)} <a href="${esc(r.url)}">${esc(r.label)}</a></li>`).join('')}</ul>` : ''}
${i.evidence.map(e => `<p><a href="${esc(e.url)}">${esc(e.name)}</a></p>`).join('')}</details>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bug Dossier — ${esc(d.project.name)}</title><style>
:root{--bg:#fbfbfa;--fg:#1d1d1b;--muted:#6b6b66;--line:#e2e1dc;--p0:#a4161a;--p1:#d9480f;--p2:#b08900;--p3:#5c7080}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--fg:#ecebe6;--muted:#a3a29b;--line:#34332f}}
body{background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;max-width:1100px;margin:0 auto;padding:16px}
h1{font-size:1.6rem;margin:.2em 0}h2{font-size:1.15rem;margin-top:1.6em;border-bottom:1px solid var(--line)}
.banner{border:1px solid var(--line);border-left:4px solid var(--p1);padding:8px 12px;margin:12px 0}
table{border-collapse:collapse;width:100%;font-size:.9rem}td,th{border-bottom:1px solid var(--line);padding:4px 6px;text-align:left}
.counts span{display:inline-block;margin-right:14px}.sev{display:inline-block;min-width:2.2em;font-weight:700}
.sev-P0 .sev{color:var(--p0)}.sev-P1 .sev{color:var(--p1)}.sev-P2 .sev{color:var(--p2)}.sev-P3 .sev{color:var(--p3)}
details.inc{border:1px solid var(--line);border-radius:6px;margin:6px 0;padding:6px 10px}summary{cursor:pointer}
.meta{color:var(--muted);font-size:.85rem}dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 12px;font-size:.9rem}dt{color:var(--muted)}
code{font-size:.85em;word-break:break-all}img{max-width:100%;border:1px solid var(--line);margin-top:6px}small{color:var(--muted)}
.diag{border-left:3px solid var(--p3);padding:4px 10px;margin:8px 0;font-size:.92rem}.diag-grounded{border-left-color:#2b8a3e}.diag p{margin:.3em 0}
ul.cites{margin:.2em 0;padding-left:1.2em}code.q{display:inline-block;background:color-mix(in srgb,var(--line) 45%,transparent);padding:1px 4px;border-radius:3px}
</style></head><body>
<h1>Bug Dossier — ${esc(d.project.name)}</h1><p class="meta">Generated ${esc(d.generatedAt)} by TestingAgent (internal engineering report).</p>
<div class="banner"><strong>Scope &amp; authorization.</strong> Environments: ${d.scope.environments.map(e => `${esc(e.name)} (${esc(e.kind)}, ${esc(e.origin)})`).join('; ')}.
Production execution ${d.scope.productionExecution ? '<strong>ENABLED</strong>' : 'disabled'}. Android packages limited to ${d.scope.androidAllowlist.map(esc).join(', ')}. Synthetic accounts only; evidence redacted before storage.</div>
<p class="meta">Diagnoses: ${d.incidents.filter(i => i.diagnosis?.status === 'grounded').length} grounded, ${d.incidents.filter(i => i.diagnosis && i.diagnosis.status !== 'grounded').length} not grounded, ${d.incidents.filter(i => !i.diagnosis).length} not yet diagnosed.</p>
<p class="counts">${counts.map(([s, n]) => `<span class="sev-${s}"><span class="sev">${s}</span> ${n}</span>`).join('')}<span>open total ${d.incidents.length}</span><span>dismissed ${d.dismissed.count}</span><span>resolved (30 d) ${d.resolvedLast30Days}</span></p>
<h2>Coverage (last 30 days of probe assertions)</h2><table><tr><th>Surface</th><th>Passed</th><th>Failed</th><th>Blocked</th><th>Skipped</th></tr>
${d.coverage.map(c => `<tr><td>${esc(c.surface)}</td><td>${c.passed}</td><td>${c.failed}</td><td>${c.blocked}</td><td>${c.skipped}</td></tr>`).join('')}</table>
<h2>Engines</h2><table><tr><th>Engine</th><th>Last status</th><th>Last run (UTC)</th><th>Runs</th></tr>
${d.engines.map(e => `<tr><td>${esc(e.engine)}</td><td>${esc(e.lastStatus)}</td><td>${esc(e.lastRun.slice(0, 16).replace('T', ' '))}</td><td>${e.runs}</td></tr>`).join('')}</table>
${d.screens.length ? `<h2>Screens and routes visited</h2><table><tr><th>Surface</th><th>Locations</th><th>Device profiles</th></tr>${d.screens.map(s => `<tr><td>${esc(s.surface)}</td><td>${s.locations}</td><td>${s.profiles}</td></tr>`).join('')}</table>` : ''}
${d.project.invariants.length ? `<h2>Spec Sheet invariants</h2><ul>${d.project.invariants.map(i => `<li><strong>${esc(i.severity)}</strong> ${esc(i.statement)} <small>(${esc(i.id)})</small></li>`).join('')}</ul>` : ''}
<h2>Open findings (${d.incidents.length})</h2>${d.incidents.map(card).join('\n')}
${d.investigations?.length ? `<h2>Investigations (${d.investigations.length})</h2>${d.investigations.map(investigationHtml).join('\n')}` : ''}
</body></html>`;
}

/** SARIF 2.1.0: one rule per defect class, one result per open incident, stable partial fingerprints. */
export function renderSarif(d: Dossier, version = '0.2.0') {
  const level = (s: string) => (s === 'P0' || s === 'P1' ? 'error' : s === 'P2' ? 'warning' : 'note');
  const classes = [...new Set(d.incidents.map(i => i.defectClass))].sort();
  const fileLike = /^[\w./-]+\.[a-z0-9]{1,8}(:\d+)?$/i;
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {driver: {name: 'TestingAgent', version, informationUri: 'https://localhost/testingagent', rules: classes.map(id => ({id, name: id, shortDescription: {text: id.replace(/-/g, ' ')}}))}},
      automationDetails: {id: `${d.project.name}/${d.generatedAt}`},
      properties: {investigations: d.investigations ?? []},
      results: d.incidents.map(i => {
        const [file, line] = i.location.split(':');
        return {
          ruleId: i.defectClass, ruleIndex: classes.indexOf(i.defectClass), level: level(i.severity),
          message: {text: i.title},
          locations: [fileLike.test(i.location)
            ? {physicalLocation: {artifactLocation: {uri: file}, ...(line ? {region: {startLine: Number(line)}} : {})}}
            : {logicalLocations: [{name: i.location, kind: i.surface === 'api' ? 'member' : 'module', fullyQualifiedName: `${i.surface}:${i.location}`}]}],
          partialFingerprints: {'testingagentIncident/v1': i.id},
          ...(i.diagnosis?.citations.length ? {relatedLocations: i.diagnosis.citations.map((c, n) => ({id: n, message: {text: `${c.role}: ${c.quote}`.slice(0, 300)},
            physicalLocation: {artifactLocation: {uri: `${c.repo}/${c.file}`}, region: {startLine: c.line}}}))} : {}),
          properties: {severity: i.severity, surface: i.surface, deviceProfile: i.deviceProfile, occurrences: i.occurrences, environment: i.environment, correlationId: i.correlationId,
            lastRunSummary: i.lastRunSummary, reproduction: i.reproduction,
            ...(i.diagnosis ? {diagnosis: {status: i.diagnosis.status, verdict: i.diagnosis.verdict, confidence: i.diagnosis.confidence, summary: i.diagnosis.summary, jobId: i.diagnosis.jobId,
              ...(i.diagnosis.status === 'grounded' ? {rootCause: i.diagnosis.rootCause, suggestedFix: i.diagnosis.suggestedFix} : {})}} : {})},
        };
      }),
    }],
  };
}

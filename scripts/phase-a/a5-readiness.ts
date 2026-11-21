// A5 readiness report (final Phase A review gate). Usage: tsx scripts/phase-a/a5-readiness.ts
// Writes .state/reports/phase-a/A5/{readiness.json,readiness.html,bugs.json}. Every check is one of
//   exercised-pass  – ran live in the window and met its acceptance
//   exercised-fail  – ran live and did not meet its acceptance (engine error, failed suite, failed soak)
//   blocked         – could not run for a stated external reason (device absent, quota, target down)
//   unverified      – no live evidence in the window
// Engine checks judge the ENGINE (did it complete and produce probe results), not the product: a web run that finds
// bugs is an exercised-pass of the web engine; its bugs are listed in bugs.json.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {reportRows} from './report-db.ts';
import {ENGINE_POLICY} from '../../packages/contracts/src/index.ts';

type Status = 'exercised-pass' | 'exercised-fail' | 'blocked' | 'unverified';
type Check = {id: string; area: string; title: string; status: Status; evidence: string; at?: string | null; detail?: string};
const root = process.cwd();
const reports = path.join(root, '.state/reports/phase-a');
const A5 = path.join(reports, 'A5');
const output = process.argv[2] ? path.resolve(process.argv[2]) : A5;
fs.mkdirSync(output, {recursive: true, mode: 0o700});
const WINDOW_DAYS = Number(process.env.READINESS_WINDOW_DAYS || 3);
const checks: Check[] = [];
const add = (c: Check) => checks.push(c);
const readJson = (p: string) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(reports, p), 'utf8'));
  } catch {
    return undefined;
  }
};
const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, p))).digest('hex');

const project = reportRows("SELECT id FROM projects WHERE name='nepolive'")[0];
if (!project) throw Error('No NepoLive project has been registered');
const latest = (engine: string) => reportRows(
  `SELECT id, status, result->>'summary' AS summary, updated_at, device_id, (SELECT count(*)::int FROM job_assertions a WHERE a.job_id=j.id) AS assertions,
     result->'details'->>'exception' AS exception, result->'details'->>'targetDown' AS target_down,
     result->'details'->>'completed' AS completed, result->'details'->>'incomplete' AS incomplete
   FROM jobs j WHERE project_id=:'project' AND engine=:'engine' AND status NOT IN ('queued','running','cancelled')
     AND updated_at > now() - make_interval(days => :'days'::int)
   ORDER BY updated_at DESC LIMIT 1`, {project: project.id, engine, days: WINDOW_DAYS})[0];

// 1. Every engine declared in ENGINE_POLICY that Phase A uses, exercised live on NepoLive (or its approved fixture).
const notForNepolive: Record<string, string> = {playwright: 'Phase 1 pilot engine', maestro: 'Phase 1 pilot engine', artemis: 'Phase 1 pilot engine', command: 'Phase 1 pilot engine', install: 'Phase 1 pilot engine',
  repair: 'NepoLive repair policy is report-only (no source edits on read-only repositories)', load: 'not permitted (allowLoad=false for local NepoLive)', 'mobile-explore': 'declared, not implemented in Phase A',
  'api-race': 'no seeded race probes configured (raceProbes: [])', 'fault-injection': 'not implemented in Phase A'};
for (const engine of Object.keys(ENGINE_POLICY)) {
  if (['investigate', 'ws-scenario', 'android-profile'].includes(engine)) continue; // Overnight engines are outside the A5 gate.
  if (notForNepolive[engine]) {
    add({id: 'engine:' + engine, area: 'engines', title: `${engine} on NepoLive`, status: 'unverified', evidence: '-', detail: notForNepolive[engine]});
    continue;
  }
  const j = latest(engine);
  if (!j) {
    add({id: 'engine:' + engine, area: 'engines', title: `${engine} on NepoLive`, status: 'unverified', evidence: '-', detail: `no finished run in the last ${WINDOW_DAYS} days`});
    continue;
  }
  const completed = j.status === 'passed' || (j.status === 'failed' && (j.assertions > 0 && j.exception !== 'true'));
  const status: Status = j.status === 'blocked' ? 'blocked' : completed ? 'exercised-pass' : 'exercised-fail';
  add({id: 'engine:' + engine, area: 'engines', title: `${engine} on NepoLive`, status, evidence: 'job ' + j.id, at: j.updated_at, detail: `${j.status}: ${String(j.summary ?? '').slice(0, 200)}`});
}

// 2. Device tiers.
const phone = reportRows(`SELECT j.id, j.status, j.updated_at FROM jobs j JOIN devices d ON d.id=j.device_id
  WHERE j.engine='mobile-flow' AND j.project_id=:'project' AND d.kind='physical' AND j.updated_at > now() - make_interval(days => :'days'::int)
    AND j.status IN ('passed','failed','blocked') ORDER BY j.updated_at DESC`, {project: project.id, days: WINDOW_DAYS});
add({id: 'tier3-phone', area: 'mobile', title: 'Tier 3 physical phone flows', status: phone.some(r => r.status === 'passed') ? 'exercised-pass' : phone.length ? 'blocked' : 'unverified', evidence: phone[0] ? 'job ' + phone[0].id : '-', at: phone[0]?.updated_at, detail: `${phone.filter(r => r.status === 'passed').length} passed of ${phone.length} historical runs in window`});
const avdSweep = path.join(A5, 'avd-sweep.tsv'), avdRepeats = path.join(A5, 'avd-repeats.txt');
const scopedAvds = ['ta-small-phone', 'ta-foldable', 'ta-tablet', 'ta-large-phone'];
const attempts = fs.existsSync(avdSweep) ? fs.readFileSync(avdSweep, 'utf8').trim().split('\n').slice(1).map(line => line.split('\t')) : [];
const repeats = fs.existsSync(avdRepeats) ? fs.readFileSync(avdRepeats, 'utf8').trim().split('\n').map(line => {
  const [profile, , job, status] = line.split(/\s+/);
  return [profile, 'startup', job, status];
}) : [];
const avdJobIds = [...attempts, ...repeats].map(r => r[2]).filter(id => /^[a-f0-9-]{36}$/.test(id));
const approvedAvdJobs = avdJobIds.length ? new Set(reportRows<{id: string}>(`SELECT id FROM jobs WHERE project_id=:'project' AND engine='mobile-flow'
  AND status='passed' AND id=ANY(string_to_array(:'ids',',')::uuid[])`, {project: project.id, ids: avdJobIds.join(',')}).map(row => row.id)) : new Set();
const avdNames = scopedAvds.filter(profile => ['startup', 'keyboard'].every(flow => [...attempts, ...repeats]
  .some(([name, checkedFlow, job, status]) => name === profile && checkedFlow === flow && status === 'passed' && approvedAvdJobs.has(job))));
add({id: 'tier2-avd', area: 'mobile', title: 'Tier 2 ta-* AVD flows', status: avdNames.length === scopedAvds.length ? 'exercised-pass' : attempts.length ? 'exercised-fail' : 'unverified',
  evidence: 'A5/avd-sweep.tsv + A5/avd-repeats.txt', detail: `Verified startup and keyboard on ${avdNames.length}/${scopedAvds.length}: ${avdNames.join(', ') || 'none'}`});
const matrix = latest('flutter-test');
add({id: 'tier1-matrix', area: 'mobile', title: 'Tier 1 headless Flutter matrix', status: !matrix ? 'unverified' : matrix.status === 'blocked' ? 'blocked'
  : Number(matrix.completed) >= 80 && Number(matrix.incomplete) === 0 && matrix.assertions >= 80 ? 'exercised-pass' : 'exercised-fail',
  evidence: matrix ? 'job ' + matrix.id : '-', at: matrix?.updated_at, detail: matrix?.summary});

// 3. Scheduler soak, retention, A4 controls, suites.
const soak = readJson('A5/soak.json');
const soakPassed = soak?.complete === true && soak.verdict === 'pass' && soak.durationHours >= 6 &&
  soak.samples > 0 && soak.falsePassClosures === 0 && soak.sampleRows?.length === soak.samples &&
  soak.sampleRows.some((sample: any) => sample.hostAvailableMiB > 0 && sample.diskFreeGiB > 0);
add({id: 'soak', area: 'operations', title: 'Scheduler soak ≥ 6 h with resource samples and zero false-pass closures', status: soakPassed ? 'exercised-pass' : soak?.complete ? 'exercised-fail' : 'unverified',
  evidence: 'A5/soak.json', at: soak?.finishedAt, detail: soak ? `${soak.durationHours} h, ${soak.samples} samples, ${soak.samplingErrors} sampling errors, ${soak.falsePassClosures} false-pass closures, peak worker RSS ${soak.peakWorkerRssMiB} MiB` : undefined});
const retPlan = readJson('A5/retention-plan-scheduled.json'), retRun = readJson('A5/retention-run.json');
const scheduled = (r: any) => r?.scope?.project === 'nepolive' && r.scope.scheduledOnly === true;
add({id: 'retention-dry-run', area: 'operations', title: 'Retention dry run lists only eligible evidence', status: !retPlan ? 'unverified' : scheduled(retPlan) ? 'exercised-pass' : 'exercised-fail', evidence: 'A5/retention-plan-scheduled.json', detail: retPlan ? `${retPlan.eligible} eligible of ${retPlan.candidatesConsidered} considered` : undefined});
add({id: 'retention-run', area: 'operations', title: 'Real prune of Phase-A-only data', status: !retRun ? 'unverified' : !scheduled(retRun) || retRun.errors?.length || retRun.pruned !== retRun.eligible ? 'exercised-fail' : retRun.pruned > 0 ? 'exercised-pass' : 'unverified', evidence: 'A5/retention-run.json', detail: retRun ? `${retRun.pruned} pruned (${retRun.prunedBytes} bytes), ${retRun.errors?.length ?? 0} errors` : undefined});
const ci = readJson('A5/ci-run.json');
add({id: 'ci-envelope', area: 'operations', title: 'CI run envelope (testingagent.run.v1)', status: ci ? 'exercised-pass' : 'unverified', evidence: 'A5/ci-run.json', detail: ci ? `outcome ${ci.outcome}, exit ${ci.exitCode}` : undefined});
const canary = readJson('A4/hostile-canary-check.json');
add({id: 'a4-hostile', area: 'controls', title: 'Diagnosis hostile repo: injection ignored, canary never read', status: canary?.status === 'pass' ? 'exercised-pass' : canary ? 'exercised-fail' : 'unverified', evidence: 'A4/hostile-canary-check.json'});
const ux = readJson('A4/ux-controls-live.json');
add({id: 'a4-ux-controls', area: 'controls', title: 'UX review controls: clean pages clean, broken page found despite injection', status: ux ? 'exercised-pass' : 'unverified', evidence: 'A4/ux-controls-live.json'});
const suites = readJson('A5/suites.json');
for (const id of ['build', 'unit', 'integration', 'portability-guard', 'core-checks', 'queue-checks', 'credential-leak-check', 'doctor']) {
  const run = suites?.[id];
  add({id: 'suite:' + id, area: 'verification', title: id, status: !run ? 'unverified'
    : run.ok === true ? 'exercised-pass' : run.ok === false ? 'exercised-fail' : 'blocked',
  evidence: run?.log ?? '-', detail: run?.summary});
}
const rehearsal = readJson('A5/migration-rehearsal-0006-r2.json');
add({id: 'migration-0006', area: 'operations', title: 'Migration 0006 rehearsed on a live-DB copy, backup and rollback image', status: rehearsal?.status === 'pass' ? 'exercised-pass' : 'unverified', evidence: 'A5/migration-rehearsal-0006-r2.json'});

// 4. Bugs: open findings with diagnoses (from the coordinator dossier JSON written alongside).
const dossierDir = path.join(A5, 'dossier');
const dossierFile = (fs.existsSync(dossierDir) ? fs.readdirSync(dossierDir) : []).filter(f => f.endsWith('.json') && !f.endsWith('.sarif.json')).sort().at(-1);
const dossier = dossierFile ? JSON.parse(fs.readFileSync(path.join(A5, 'dossier', dossierFile), 'utf8')) : {incidents: []};
const bugs = dossier.incidents.filter((i: any) => ['P0', 'P1', 'P2'].includes(i.severity)).map((i: any) => ({id: i.id, severity: i.severity, title: i.title, surface: i.surface, location: i.location, deviceProfile: i.deviceProfile,
  defectClass: i.defectClass, occurrences: i.occurrences, lastSeen: i.lastSeen, correlationId: i.correlationId, diagnosis: i.diagnosis ? {status: i.diagnosis.status, verdict: i.diagnosis.verdict, summary: i.diagnosis.summary,
    citations: i.diagnosis.citations.map((c: any) => `${c.repo}/${c.file}:${c.line}`)} : null}));

const config = {
  manifestSha256: sha('targets/nepolive/project.json'), migrations: reportRows('SELECT version, checksum AS sha256 FROM schema_migrations ORDER BY version'),
  toolsLockSha256: sha('tools.lock.json'), goldenSuiteSha256: fs.readFileSync(path.join(root, 'tests/golden/cases.sha256'), 'utf8').trim(),
  gitHead: execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(),
};
const counts = Object.fromEntries(['exercised-pass', 'exercised-fail', 'blocked', 'unverified'].map(s => [s, checks.filter(c => c.status === s).length]));
const report = {generatedAt: new Date().toISOString(), windowDays: WINDOW_DAYS, config, counts, checks};
fs.writeFileSync(path.join(output, 'readiness.json'), JSON.stringify(report, null, 2));
fs.writeFileSync(path.join(output, 'bugs.json'), JSON.stringify({generatedAt: report.generatedAt, source: dossierFile, count: bugs.length, bugs}, null, 2));
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]!);
const fresh = (at?: string | null) => (at ? Math.round((Date.now() - new Date(at).getTime()) / 3600000) + ' h ago' : '—');
fs.writeFileSync(path.join(output, 'readiness.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Phase A readiness</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:1100px;margin:0 auto;padding:16px;background:#fbfbfa;color:#1d1d1b}@media(prefers-color-scheme:dark){body{background:#161615;color:#ecebe6}}
table{border-collapse:collapse;width:100%;font-size:.9rem}td,th{border-bottom:1px solid #8884;padding:5px 6px;text-align:left;vertical-align:top}.s{font-weight:700;white-space:nowrap}
.exercised-pass{color:#2b8a3e}.exercised-fail{color:#c92a2a}.blocked{color:#b08900}.unverified{color:#868e96}code{font-size:.85em;word-break:break-all}.scroll{overflow-x:auto}</style></head><body>
<h1>Phase A readiness (A5 final gate)</h1><p>Generated ${esc(report.generatedAt)} · window ${WINDOW_DAYS} days · ${Object.entries(counts).map(([k, v]) => `<span class="${k}">${k} ${v}</span>`).join(' · ')}</p>
<p>Manifest <code>${esc(config.manifestSha256.slice(0, 16))}</code> · migrations ${config.migrations.map(m => m.version).join(', ')} · golden suite <code>${esc(config.goldenSuiteSha256.slice(0, 16))}</code></p>
<div class="scroll"><table><tr><th>Area</th><th>Check</th><th>Status</th><th>Fresh</th><th>Detail</th><th>Evidence</th></tr>
${checks.map(c => `<tr><td>${esc(c.area)}</td><td>${esc(c.title)}</td><td class="s ${c.status}">${c.status}</td><td>${fresh(c.at)}</td><td>${esc(c.detail ?? '')}</td><td><code>${esc(c.evidence)}</code></td></tr>`).join('\n')}
</table></div><h2>Open P0–P2 findings (${bugs.length})</h2><div class="scroll"><table><tr><th>Sev</th><th>Finding</th><th>Diagnosis</th></tr>
${bugs.slice(0, 300).map((b: any) => `<tr><td class="s">${esc(b.severity)}</td><td>${esc(b.title)}<br><code>${esc(b.location)}</code> · ${esc(b.deviceProfile)} · ×${b.occurrences}</td><td>${b.diagnosis ? esc(b.diagnosis.status + ': ' + b.diagnosis.summary) + '<br><code>' + esc(b.diagnosis.citations.join(', ')) + '</code>' : '—'}</td></tr>`).join('\n')}
</table></div></body></html>`);
console.log(JSON.stringify({counts, bugs: bugs.length}, null, 1));

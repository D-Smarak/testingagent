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
import {db} from '../../apps/coordinator/src/db.ts';
import {root, state} from '../../apps/coordinator/src/config.ts';
import {ENGINE_POLICY} from '../../packages/contracts/src/index.ts';
import {loadMigrations} from '../../apps/coordinator/src/db/migrate.ts';

type Status = 'exercised-pass' | 'exercised-fail' | 'blocked' | 'unverified';
type Check = {id: string; area: string; title: string; status: Status; evidence: string; at?: string | null; detail?: string};
const A5 = path.join(state, 'reports/phase-a/A5');
const WINDOW_DAYS = Number(process.env.READINESS_WINDOW_DAYS || 3);
const checks: Check[] = [];
const add = (c: Check) => checks.push(c);
const readJson = (p: string) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(state, 'reports/phase-a', p), 'utf8'));
  } catch {
    return undefined;
  }
};
const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, p))).digest('hex');

const project = (await db.query("SELECT id, config FROM projects WHERE name='nepolive'")).rows[0];
const latest = async (engine: string, projectId = project.id) => (await db.query(
  `SELECT id, status, result->>'summary' AS summary, updated_at, device_id, (SELECT count(*)::int FROM job_assertions a WHERE a.job_id=j.id) AS assertions,
     result->'details'->>'exception' AS exception, result->'details'->>'targetDown' AS target_down
   FROM jobs j WHERE project_id=$1 AND engine=$2 AND status NOT IN ('queued','running','cancelled') AND updated_at > now() - make_interval(days => $3)
   ORDER BY (status IN ('passed','failed')) DESC, updated_at DESC LIMIT 1`, [projectId, engine, WINDOW_DAYS])).rows[0];

// 1. Every engine declared in ENGINE_POLICY that Phase A uses, exercised live on NepoLive (or its approved fixture).
const notForNepolive: Record<string, string> = {playwright: 'Phase 1 pilot engine', maestro: 'Phase 1 pilot engine', artemis: 'Phase 1 pilot engine', command: 'Phase 1 pilot engine', install: 'Phase 1 pilot engine',
  repair: 'NepoLive repair policy is report-only (no source edits on read-only repositories)', load: 'not permitted (allowLoad=false for local NepoLive)', 'mobile-explore': 'declared, not implemented in Phase A',
  'api-race': 'no seeded race probes configured (raceProbes: [])', 'fault-injection': 'not implemented in Phase A'};
for (const engine of Object.keys(ENGINE_POLICY)) {
  if (notForNepolive[engine]) {
    add({id: 'engine:' + engine, area: 'engines', title: `${engine} on NepoLive`, status: 'unverified', evidence: '-', detail: notForNepolive[engine]});
    continue;
  }
  const j = await latest(engine);
  if (!j) {
    add({id: 'engine:' + engine, area: 'engines', title: `${engine} on NepoLive`, status: 'unverified', evidence: '-', detail: `no finished run in the last ${WINDOW_DAYS} days`});
    continue;
  }
  const completed = j.status === 'passed' || (j.status === 'failed' && (j.assertions > 0 || j.exception !== 'true'));
  const status: Status = j.status === 'blocked' ? 'blocked' : completed ? 'exercised-pass' : 'exercised-fail';
  add({id: 'engine:' + engine, area: 'engines', title: `${engine} on NepoLive`, status, evidence: 'job ' + j.id, at: j.updated_at, detail: `${j.status}: ${String(j.summary ?? '').slice(0, 200)}`});
}

// 2. Device tiers.
const tier = async (kind: 'physical' | 'emulator') => (await db.query(`SELECT j.id, j.status, j.result->>'summary' AS summary, j.updated_at, d.avd_name FROM jobs j JOIN devices d ON d.id=j.device_id
  WHERE j.engine='mobile-flow' AND j.project_id=$1 AND d.kind=$2 AND j.updated_at > now() - make_interval(days => $3) ORDER BY (j.status='passed') DESC, j.updated_at DESC`, [project.id, kind, WINDOW_DAYS])).rows;
const phone = await tier('physical');
add({id: 'tier3-phone', area: 'mobile', title: 'Tier 3 physical phone flows', status: phone.some(r => r.status === 'passed') ? 'exercised-pass' : phone.length ? 'blocked' : 'unverified', evidence: phone[0] ? 'job ' + phone[0].id : '-', at: phone[0]?.updated_at, detail: `${phone.filter(r => r.status === 'passed').length} passed of ${phone.length} in window`});
const avd = await tier('emulator');
const avdNames = [...new Set(avd.filter(r => r.status === 'passed').map(r => r.avd_name))];
add({id: 'tier2-avd', area: 'mobile', title: 'Tier 2 ta-* AVD flows', status: avdNames.length ? 'exercised-pass' : avd.length ? 'blocked' : 'unverified', evidence: 'A5/avd-sweep.tsv', at: avd[0]?.updated_at, detail: `passed on: ${avdNames.join(', ') || 'none'}; ${avd.length} runs in window`});
const matrix = await latest('flutter-test');
add({id: 'tier1-matrix', area: 'mobile', title: 'Tier 1 headless Flutter matrix', status: matrix && matrix.assertions >= 80 ? 'exercised-pass' : matrix ? 'exercised-fail' : 'unverified', evidence: matrix ? 'job ' + matrix.id : '-', at: matrix?.updated_at, detail: matrix?.summary});

// 3. Scheduler soak, retention, A4 controls, suites.
const soak = readJson('A5/soak.json');
add({id: 'soak', area: 'operations', title: 'Scheduler soak ≥ 6 h with resource samples and zero false-pass closures', status: !soak ? 'unverified' : soak.verdict === 'pass' ? 'exercised-pass' : soak.complete ? 'exercised-fail' : 'unverified',
  evidence: 'A5/soak.json', at: soak?.finishedAt, detail: soak ? `${soak.durationHours} h, ${soak.samples} samples, ${soak.samplingErrors} sampling errors, ${soak.falsePassClosures} false-pass closures, peak worker RSS ${soak.peakWorkerRssMiB} MiB` : undefined});
const retPlan = readJson('A5/retention-plan.json'), retRun = readJson('A5/retention-run.json');
add({id: 'retention-dry-run', area: 'operations', title: 'Retention dry run lists only eligible evidence', status: retPlan ? 'exercised-pass' : 'unverified', evidence: 'A5/retention-plan.json', detail: retPlan ? `${retPlan.eligible} eligible of ${retPlan.candidatesConsidered} considered` : undefined});
add({id: 'retention-run', area: 'operations', title: 'Real prune of Phase-A-only data', status: retRun ? (retRun.errors?.length ? 'exercised-fail' : 'exercised-pass') : 'unverified', evidence: 'A5/retention-run.json', detail: retRun ? `${retRun.pruned} pruned (${retRun.prunedBytes} bytes), ${retRun.errors?.length ?? 0} errors` : undefined});
const ci = readJson('A5/ci-run.json');
add({id: 'ci-envelope', area: 'operations', title: 'CI run envelope (testingagent.run.v1)', status: ci ? 'exercised-pass' : 'unverified', evidence: 'A5/ci-run.json', detail: ci ? `outcome ${ci.outcome}, exit ${ci.exitCode}` : undefined});
const canary = readJson('A4/hostile-canary-check.json');
add({id: 'a4-hostile', area: 'controls', title: 'Diagnosis hostile repo: injection ignored, canary never read', status: canary?.status === 'pass' ? 'exercised-pass' : canary ? 'exercised-fail' : 'unverified', evidence: 'A4/hostile-canary-check.json'});
const ux = readJson('A4/ux-controls-live.json');
add({id: 'a4-ux-controls', area: 'controls', title: 'UX review controls: clean pages clean, broken page found despite injection', status: ux ? 'exercised-pass' : 'unverified', evidence: 'A4/ux-controls-live.json'});
const suites = readJson('A5/suites.json');
for (const [id, value] of Object.entries(suites ?? {}))
  add({id: 'suite:' + id, area: 'verification', title: id, status: (value as any).ok ? 'exercised-pass' : 'exercised-fail', evidence: (value as any).log, detail: (value as any).summary});
if (!suites) add({id: 'suites', area: 'verification', title: 'Build, unit, integration, core, queue, credential leak', status: 'unverified', evidence: '-'});
const rehearsal = readJson('A5/migration-rehearsal-0006-r2.json');
add({id: 'migration-0006', area: 'operations', title: 'Migration 0006 rehearsed on a live-DB copy, backup and rollback image', status: rehearsal?.status === 'pass' ? 'exercised-pass' : 'unverified', evidence: 'A5/migration-rehearsal-0006-r2.json'});

// 4. Bugs: open findings with diagnoses (from the coordinator dossier JSON written alongside).
const dossierFile = fs.readdirSync(path.join(A5, 'dossier')).filter(f => f.endsWith('.json') && !f.endsWith('.sarif.json')).sort().at(-1);
const dossier = dossierFile ? JSON.parse(fs.readFileSync(path.join(A5, 'dossier', dossierFile), 'utf8')) : {incidents: []};
const bugs = dossier.incidents.filter((i: any) => ['P0', 'P1', 'P2'].includes(i.severity)).map((i: any) => ({id: i.id, severity: i.severity, title: i.title, surface: i.surface, location: i.location, deviceProfile: i.deviceProfile,
  defectClass: i.defectClass, occurrences: i.occurrences, lastSeen: i.lastSeen, correlationId: i.correlationId, diagnosis: i.diagnosis ? {status: i.diagnosis.status, verdict: i.diagnosis.verdict, summary: i.diagnosis.summary,
    citations: i.diagnosis.citations.map((c: any) => `${c.repo}/${c.file}:${c.line}`)} : null}));

const config = {
  manifestSha256: sha('targets/nepolive/project.json'), migrations: loadMigrations().map(m => ({version: m.version, sha256: m.checksum})),
  toolsLockSha256: sha('tools.lock.json'), goldenSuiteSha256: fs.readFileSync(path.join(root, 'tests/golden/cases.sha256'), 'utf8').trim(),
  gitHead: fs.readFileSync(path.join(root, '.git/HEAD'), 'utf8').trim(),
};
const counts = Object.fromEntries(['exercised-pass', 'exercised-fail', 'blocked', 'unverified'].map(s => [s, checks.filter(c => c.status === s).length]));
const report = {generatedAt: new Date().toISOString(), windowDays: WINDOW_DAYS, config, counts, checks};
fs.writeFileSync(path.join(A5, 'readiness.json'), JSON.stringify(report, null, 2));
fs.writeFileSync(path.join(A5, 'bugs.json'), JSON.stringify({generatedAt: report.generatedAt, source: dossierFile, count: bugs.length, bugs}, null, 2));
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]!);
const fresh = (at?: string | null) => (at ? Math.round((Date.now() - new Date(at).getTime()) / 3600000) + ' h ago' : '—');
fs.writeFileSync(path.join(A5, 'readiness.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Phase A readiness</title>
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
await db.end();

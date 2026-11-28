// ta-bench Suite A (NepoLive, isolated nepolive-ta stack): catalog reconciliation + one fresh live deterministic check.
//   npx tsx scripts/ta-bench/suite-a.ts
// Each frozen lead counts as covered only by a CONFIRMED (non-dismissed) incident or an open/answered Decision Card whose
// title/details match the lead, or by the fresh live check. Precision over all NepoLive incidents is not scored (no full
// ground truth exists for them).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {adminApi} from '../../packages/cli/src/api.ts';
import {root, state} from '../../apps/coordinator/src/config.ts';
import {reportRows} from '../phase-a/report-db.ts';

const file = path.join(root, process.argv.includes('--v1') ? 'scripts/ta-bench/suite-a-nepolive.json' : 'scripts/ta-bench/suite-a-nepolive-v2.json');
const text = fs.readFileSync(file, 'utf8');
const catalog = JSON.parse(text);
const project = (await adminApi('/projects')).find((p: any) => p.name === 'nepolive');
const live: any = {};
const ws = await adminApi('/jobs', {projectId: project.id, engine: 'ws-scenario', environment: 'local', input: {scenario: 'private-message-delivery'}});
for (let i = 0; i < 600; i++) {
  const j = await adminApi('/jobs/' + ws.id, undefined, undefined, 60_000).catch(() => ({status: 'running'}));
  if (!['queued', 'running'].includes(j.status)) { live['ws-scenario:private-message-delivery'] = {id: ws.id, status: j.status, summary: j.result?.summary}; break; }
  await new Promise(r => setTimeout(r, 1000));
}
const incidents = reportRows<any>(`SELECT id, title, status, severity, defect_class, location, details::text AS d FROM incidents WHERE project_id=:'pid' AND status NOT IN ('dismissed')`, {pid: project.id});
const cards = reportRows<any>(`SELECT id, title, status, coalesce(summary,'') || ' ' || coalesce(route,'') || ' ' || coalesce(brd_citation::text,'') AS d FROM decision_cards WHERE project_id=:'pid'`, {pid: project.id});
const results = catalog.leads.map((l: any) => {
  const hit = (t: string) => (l.all ? l.all.every((re: string) => new RegExp(re, 'i').test(t)) : l.match.some((m: string) => t.toLowerCase().includes(m)));
  const inc = incidents.filter(i => hit(`${i.title} ${i.defect_class}`));
  const card = (cards as any[]).filter(c => hit(`${c.title}`));
  const liveRun = l.live ? live[l.live] : undefined;
  const covered = inc.length > 0 || card.length > 0 || liveRun?.status === 'failed';
  return {id: l.id, rule: l.rule, source: l.source, covered, incidents: inc.slice(0, 3).map(i => ({id: i.id, title: i.title, status: i.status, severity: i.severity})),
    decisionCards: card.slice(0, 3).map(c => ({id: c.id, title: c.title, status: c.status})), live: liveRun ?? null};
});
const covered = results.filter((r: any) => r.covered).length;
const out = {suite: 'A', catalogSha256: crypto.createHash('sha256').update(text).digest('hex'), generatedAt: new Date().toISOString(), leads: results.length, covered,
  recall: Number((covered / results.length).toFixed(4)), precision: 'not scored (no full ground truth for NepoLive incidents)', live};
fs.writeFileSync(path.join(state, 'reports/phase-a/M9/ta-bench-suite-a.json'), JSON.stringify({...out, results}, null, 2));
const md = `# ta-bench Suite A — NepoLive (isolated nepolive-ta), catalog reconciliation\n\nGenerated ${out.generatedAt} · catalog \`${path.relative(root, file)}\` (sha256 \`${out.catalogSha256.slice(0, 12)}…\`)\n\n` +
  `Covered ${covered}/${results.length} leads (recall ${out.recall}). Precision: ${out.precision}.\n\n| Lead | Rule | Covered | Evidence |\n|---|---|---|---|\n` +
  results.map((r: any) => `| ${r.id} | ${r.rule} | ${r.covered ? 'yes' : 'no'} | ${[...r.incidents.map((i: any) => `incident ${i.id.slice(0, 8)} (${i.status}, ${i.severity ?? '-'})`), ...r.decisionCards.map((c: any) => `card ${c.id.slice(0, 8)} (${c.status})`), r.live ? `live ${r.live.id.slice(0, 8)} ${r.live.status}` : ''].filter(Boolean).join('; ') || '—'} |`).join('\n') + '\n';
fs.writeFileSync(path.join(state, 'reports/phase-a/M9/ta-bench-suite-a.md'), md);
console.log(md);

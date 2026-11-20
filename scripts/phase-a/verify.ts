// Phase A milestone verification. Runs suites and live checks, records honest per-check status with logs.
import fs from 'node:fs';
import path from 'node:path';
import {root, state, run} from '../../packages/worker/src/runtime.ts';

const milestone = process.argv[process.argv.indexOf('--milestone') + 1] || 'A1';
if (!['A1', 'A2'].includes(milestone)) throw Error('Milestones A1 and A2 are implemented');
const out = path.join(state, 'reports/phase-a', milestone);
fs.mkdirSync(path.join(out, 'logs'), {recursive: true});
const tsx = path.join(root, 'node_modules/.bin/tsx');
const checks: any[] = [];

async function step(id: string, title: string, cmd: string, args: string[], opts: {timeout?: number; expectFail?: string} = {}) {
  const started = Date.now();
  const r = await run(cmd, args, {timeout: opts.timeout ?? 600000});
  const log = path.join(out, 'logs', id + '.log');
  fs.writeFileSync(log, r.stdout + '\n' + r.stderr);
  const counts = (r.stdout + r.stderr).match(/ℹ pass (\d+)[\s\S]*?ℹ fail (\d+)/);
  checks.push({id, title, status: r.code === 0 ? 'pass' : opts.expectFail ? 'known-fail' : 'fail', exitCode: r.code, seconds: (Date.now() - started) / 1000, tests: counts ? {pass: Number(counts[1]), fail: Number(counts[2])} : undefined, note: r.code !== 0 ? opts.expectFail : undefined, log: path.relative(state, log)});
}
const reportFile = (name: string) => {
  const p = path.join(out, name);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
};

await step('typecheck', 'TypeScript typecheck (all workspaces)', 'npm', ['run', 'typecheck']);
await step('unit', 'Unit tests incl. Phase 1 permission tests', 'npm', ['test']);
await step('integration', 'Integration tests on throwaway DB/bucket and fixtures', 'npm', ['run', 'test:integration'], {timeout: 1800000});
await step('queue-checks', 'Phase 1 regression: queue/lease/fencing checks', tsx, ['scripts/queue-checks.ts']);
await step('core-checks', 'Phase 1 regression: core checks', tsx, ['scripts/core-checks.ts']);
await step('pilot-web', 'Phase 1 regression: pilot web Playwright via isolated runner', path.join(root, 'bin/testingagent'), ['test', 'pilot-web', '--wait'], {timeout: 300000});
await step('credential-leak', 'Exact-value credential leak scan (labels only)', 'python3', ['scripts/credential-leak-check.py']);
if (milestone === 'A1') {
  for (const [id, file, title] of [
    ['migration-rehearsal', 'migration-rehearsal.json', 'Migrations rehearsed on a copy of the live DB'],
    ['live-artifact', 'live-artifact-check.json', '400 MiB streamed through the 384 MiB coordinator container; 64 MiB stored'],
    ['partition', 'partition-check.json', 'Coordinator partition: worker stops side effects before lease expiry'],
  ] as const) {
    const r = reportFile(file);
    checks.push({id, title, status: r?.status ?? 'unverified', report: path.join('reports/phase-a', milestone, file)});
  }
} else {
  // Live NepoLive runs are recorded separately (scripts/phase-a/a2-live-suite.ts); executed = pass, findings are listed, not hidden.
  // Superseded rounds (detector bugs since fixed) are kept on disk as superseded-*.json and listed, not counted.
  const superseded = fs.readdirSync(out).filter(f => /^superseded-.*\.json$/.test(f));
  if (superseded.length) checks.push({id: 'superseded-runs', title: 'Earlier live rounds superseded after detector fixes', status: 'info', note: superseded.join(', ')});
  for (const file of fs.readdirSync(out).filter(f => /^live-suite.*\.json$/.test(f))) {
    for (const r of reportFile(file).results) checks.push({id: `${file.replace('.json', '')}:${r.engine}`, title: `Live NepoLive ${r.engine}`, status: r.status === 'blocked' ? 'blocked' : 'exercised', note: `${r.summary}${Object.keys(r.failedByClass ?? {}).length ? ' | findings: ' + JSON.stringify(r.failedByClass) : ''}`, report: path.join('reports/phase-a', milestone, file)});
  }
}
const metrics = await (await fetch('http://127.0.0.1:18401/metrics')).text();
const ttl = Number(metrics.match(/testingagent_bao_token_ttl_seconds (\d+)/)?.[1]);
checks.push({id: 'bao-periodic', title: 'OpenBao periodic token renewed by the coordinator', status: ttl > 48 * 3600 ? 'pass' : 'fail', ttlSeconds: ttl});

const report = {milestone, generatedAt: new Date().toISOString(), branch: (await run('git', ['branch', '--show-current'])).stdout.trim(), head: (await run('git', ['rev-parse', 'HEAD'])).stdout.trim(), checks, summary: checks.reduce((a: any, c) => ((a[c.status] = (a[c.status] || 0) + 1), a), {})};
fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify(report, null, 2));
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]!);
fs.writeFileSync(
  path.join(out, 'summary.html'),
  `<!doctype html><meta charset="utf-8"><title>Phase A ${milestone} verification</title><style>body{font:15px system-ui;max-width:1000px;margin:32px auto;padding:0 16px}td,th{padding:8px;border-bottom:1px solid #ddd;text-align:left;vertical-align:top}.pass{color:#16794a}.fail{color:#b00020}.blocked,.known-fail{color:#9a6700}.exercised{color:#1d4ed8}.info{color:#555}</style><h1>Phase A ${milestone} verification</h1><p>${esc(report.generatedAt)} · branch ${esc(report.branch)} · ${esc(JSON.stringify(report.summary))}</p><table><tr><th>Check</th><th>Status</th><th>Detail</th></tr>${checks.map(c => `<tr><td>${esc(c.title)}</td><td class="${esc(c.status)}">${esc(c.status)}</td><td>${esc(c.tests ? `${c.tests.pass} passed, ${c.tests.fail} failed` : '')} ${esc(c.note || '')} ${esc(c.log || c.report || '')}</td></tr>`).join('')}</table>`,
);
console.log(JSON.stringify(report.summary), path.join(out, 'summary.html'));
if (checks.some(c => c.status === 'fail')) process.exitCode = 1;

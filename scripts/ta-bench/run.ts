// ta-bench — reproducible full-stack benchmark (M9 Phase 9E). Suite B = external portability fixture (ta-bench-shop).
//
//   npx tsx scripts/ta-bench/run.ts --suite B [--fixture-url http://127.0.0.1:18480]
//
// Arm 1 (M8 baseline): the existing engines only — web route matrix (axe, headers, HTTP errors), bounded web explorer,
//   API contract. Arm 2 (M9 full stack): the same engine findings + requirement oracles authored from the fixture's
//   written requirements (fixtures/ta-bench-shop/requirements.md) through a warm session, with every exploration/oracle
//   candidate passed through the Clean-Room Reproducer Gate (3 clean attempts, 0 model calls) before it counts.
// Scoring: ground truth = fixtures/ta-bench-shop/ground-truth.json (sha256 in scripts/ta-bench/manifest.json). Precision
// counts only findings in the catalog's categories; real but out-of-scope findings (e.g. missing security headers) are
// listed, not scored either way.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {adminApi} from '../../packages/cli/src/api.ts';
import {summarizeLatencies} from '../../packages/contracts/src/index.ts';
import {root, state} from '../../apps/coordinator/src/config.ts';
import {reportRows} from '../phase-a/report-db.ts';

const arg = (n: string, d?: string) => (process.argv.includes('--' + n) ? process.argv[process.argv.indexOf('--' + n) + 1] : d);
const fixture = arg('fixture-url', 'http://127.0.0.1:18480')!;
const project = 'ta-bench-shop';
const outDir = path.join(state, 'reports/phase-a/M9');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'scripts/ta-bench/manifest.json'), 'utf8'));
const gtFile = path.join(root, manifest.suites.B.groundTruth);
const gtText = fs.readFileSync(gtFile, 'utf8');
if (crypto.createHash('sha256').update(gtText).digest('hex') !== manifest.suites.B.groundTruthSha256) throw Error('Ground truth sha256 does not match the ta-bench manifest');
const gt = JSON.parse(gtText);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const t0 = Date.now();

const projectRow = (await adminApi('/projects')).find((p: any) => p.name === project);
if (!projectRow) throw Error('Register targets/ta-bench-shop/project.json first');
await fetch(fixture + '/__reset', {method: 'POST'});

async function runJob(body: any) {
  const job = await adminApi('/jobs', {projectId: projectRow.id, environment: 'local', ...body}, undefined, 60_000);
  for (let i = 0; i < 900; i++) {
    // Transient coordinator stalls must not abort a 10-minute benchmark: retry the status read.
    const j = await adminApi('/jobs/' + job.id, undefined, undefined, 60_000).catch(() => ({status: 'running'}));
    if (!['queued', 'running'].includes(j.status)) return j;
    await sleep(1000);
  }
  throw Error('job timed out ' + job.id);
}
const failedAssertions = (jobIds: string[]) => reportRows<any>(`SELECT j.engine, a.probe_key, a.details FROM job_assertions a JOIN jobs j ON j.id=a.job_id
  WHERE a.status='failed' AND a.job_id = ANY(string_to_array(:'ids', ',')::uuid[])`, {ids: jobIds.join(',')});

// ---------------- Arm 1: M8 engines ----------------
const m8Jobs = [
  await runJob({engine: 'web', targetId: 'shop-web', input: {viewports: ['web-desktop']}}),
  await runJob({engine: 'web', targetId: 'shop-web', input: {mode: 'explore', maxSteps: 12, maxMinutes: 3}}),
  await runJob({engine: 'api-contract', targetId: 'shop-api', input: {}}),
];
// job_assertions.probe_key is a hash; the readable probe (surface, location, defectClass) is in details.probe.
const m8Findings = failedAssertions(m8Jobs.map(j => j.id)).map(a => ({source: a.engine,
  probeKey: `${a.details?.probe?.surface ?? '?'} ${a.details?.probe?.location ?? '?'}`, defectClass: String(a.details?.probe?.defectClass ?? ''),
  signature: String(a.details?.signature ?? ''), title: String(a.details?.title ?? '')}));

// ---------------- Arm 2: M9 requirement oracles + clean-room gate ----------------
const s = await adminApi('/sessions', {project, surface: 'web', targetId: 'shop-web', baseUrl: '/'}, undefined, 70_000);
if (!s.ready) throw Error('session not ready');
const cmd = (command: unknown) => adminApi(`/sessions/${s.sessionId}/commands`, {command, timeoutMs: 90_000}, undefined, 100_000).then(r => r.result);
const stepLatencies: number[] = [];
let cacheHits = 0, intentSteps = 0;
const step = async (st: any) => {
  const r = await cmd({op: 'step', step: st, flowKey: 'ta-bench-B', screenshot: false});
  stepLatencies.push(r.latencyMs);
  if (st.target?.intent) {
    intentSteps++;
    if (r.cacheHit) cacheHits++;
  }
  return r;
};
const candidates: any[] = [];
const oracleLog: any[] = [];
try {
  // SHOP-VAT (business rule over the live API).
  const vat = await cmd({op: 'oracle', kind: 'brd', spec: {ruleId: 'SHOP-VAT', source: {path: '/api/products'}, forEach: 'items', expect: 'unitTotal == round(price * (1 - discount) * 1.13)'}});
  oracleLog.push({rule: 'SHOP-VAT', ...vat});
  if (!vat.holds) candidates.push({id: 'shop-vat', surface: 'api', defectClass: 'business-rule-vat', route: '/api/products', probeKey: 'BRD SHOP-VAT /api/products', summary: vat.summary,
    signal: {kind: 'http-status', method: 'GET', path: '/api/products', status: 200}, steps: [], gateMode: 'oracle'});
  // SHOP-ORDERS (authorization): Alice must not read Bob's order.
  const idor = await cmd({op: 'oracle', kind: 'api-op', spec: {path: '/api/orders/o-bob-1', auth: {role: 'userA'}, expectStatus: [403, 404]}});
  oracleLog.push({rule: 'SHOP-ORDERS', ...idor});
  // SHOP-API (input validation): invalid pagination must be a 4xx.
  const page = await cmd({op: 'oracle', kind: 'api-op', spec: {path: '/api/products?page=-1', expectStatus: [400, 422]}});
  oracleLog.push({rule: 'SHOP-API', ...page});
  // The IDOR oracle ran as userA through the credential broker; it is gated like every other candidate (3 fresh reads).
  if (!idor.holds && idor.details?.status === 200) candidates.push({id: 'shop-orders-idor', surface: 'api', defectClass: 'idor', route: '/api/orders/o-bob-1', probeKey: 'GET /api/orders/{id} as non-owner',
    summary: idor.summary, signal: {kind: 'http-status', method: 'GET', path: '/api/orders/o-bob-1', status: 200}, steps: [], auth: {role: 'userA'}});
  if (!page.holds) candidates.push({id: 'shop-api-pagination', surface: 'api', defectClass: 'api-5xx', route: '/api/products?page=-1', probeKey: 'GET /api/products?page=-1',
    summary: page.summary, signal: {kind: 'http-5xx', path: '/api/products'}, steps: []});
  // SHOP-CART (silent failure): every listed product can be added; the UI must not confirm a failed add.
  for (const name of ['Himalayan Tea', 'Singing Bowl']) {
    await step({action: 'goto', route: '/products'});
    const r = await step({action: 'tap', target: {intent: `tap "Add to cart" in "${name}"`}});
    const failed = (r.correlatedHttp ?? []).find((h: any) => h.path === '/api/cart/items' && h.status >= 500);
    oracleLog.push({rule: 'SHOP-CART', product: name, ok: r.ok, http: r.correlatedHttp});
    if (failed) candidates.push({id: `shop-cart-${name.toLowerCase().replace(/\W+/g, '-')}`, surface: 'web', defectClass: 'silent-api-failure', route: '/products',
      probeKey: 'POST /api/cart/items', summary: `Add to cart for ${name} answered HTTP ${failed.status}; the UI still confirmed`,
      signal: {kind: 'http-status', method: 'POST', path: '/api/cart/items', status: failed.status},
      steps: [{action: 'goto', route: '/products'}, {action: 'tap', target: {intent: `tap "Add to cart" in "${name}"`}}]});
  }
  // SHOP-ERRORS: unknown products never show a stack trace.
  for (const route of ['/product/2', '/product/999']) {
    const r = await step({action: 'goto', route});
    oracleLog.push({rule: 'SHOP-ERRORS', route, violations: r.temporalViolations});
    if (r.temporalViolations?.includes('no-raw-error-leak')) candidates.push({id: `shop-raw-error-${route.split('/').pop()}`, surface: 'web', defectClass: 'raw-error-leak', route,
      probeKey: 'GET ' + route, summary: `Raw developer error text on ${route}`, signal: {kind: 'raw-error-text', pattern: 'TypeError'}, steps: [{action: 'goto', route}]});
  }
  // Warm replay of the cart flow (locator cache) for the latency / hit-rate columns.
  for (let i = 0; i < 2; i++) {
    await step({action: 'goto', route: '/products'});
    await step({action: 'tap', target: {intent: 'tap "Add to cart" in "Himalayan Tea"'}});
    await step({action: 'tap', target: {intent: 'tap "Cart"'}});
  }
} finally {
  await adminApi(`/sessions/${s.sessionId}`, undefined, 'DELETE', 30_000).catch(() => undefined);
}
const gateJob = candidates.length ? await runJob({engine: 'repro-gate', targetId: 'shop-web', input: {candidates: candidates.map(({gateMode, ...c}) => c), attempts: 3}}) : null;
const verdicts: any[] = gateJob?.result?.details?.verdicts ?? [];
const confirmed = new Set(verdicts.filter(v => v.reproduced).map(v => v.candidateId));
// VAT: the gate reproduces the HTTP response; the rule itself is re-evaluated deterministically on each fresh read.
const vatRows = await fetch(fixture + '/api/products').then(r => r.json());
const vatStillFails = vatRows.items.some((p: any) => p.unitTotal !== Math.round(p.price * (1 - p.discount) * 1.13));
const m9Confirmed = [
  ...candidates.filter(c => confirmed.has(c.id) && (c.id !== 'shop-vat' || vatStillFails)).map(c => ({source: 'm9-oracle+gate', probeKey: c.probeKey, defectClass: c.defectClass})),
];

// ---------------- scoring ----------------
type Finding = {source: string; probeKey: string; signature?: string; title?: string; defectClass?: string};
function match(f: Finding): string | 'out-of-scope' | 'false-positive' {
  const k = f.probeKey + ' ' + (f.defectClass ?? '') + ' ' + (f.signature ?? '') + ' ' + (f.title ?? '');
  if (/business-rule-vat|SHOP-VAT/.test(k)) return 'TB-01';
  if (/silent-api|cart\/items/.test(k)) return 'TB-02';
  if (/idor|orders\/\{id\}/.test(k)) return 'TB-03';
  if (/page=-1|api-5xx/.test(k) && /products/.test(k)) return 'TB-04';
  if (/a11y-violation/.test(k) && /button-name/.test(k)) return 'TB-05';
  if (/raw-error|product\/999/.test(k) || (/error-boundary/.test(k) && /product\//.test(k))) return 'TB-06';
  if (/header|cookie|csp|hsts|frame|nosniff|vitals|lcp|cls|long-task|web-vital|referrer|permissions-policy/i.test(k)) return 'out-of-scope';
  if (/a11y-violation/.test(k)) return 'out-of-scope';
  return 'false-positive';
}
function score(findings: Finding[]) {
  const scored = findings.map(f => ({...f, match: match(f)}));
  const inScope = scored.filter(f => f.match !== 'out-of-scope');
  const truePos = inScope.filter(f => f.match !== 'false-positive');
  const recalled = new Set(truePos.map(f => f.match));
  return {reported: findings.length, inScopeReported: inScope.length, truePositives: truePos.length, falsePositives: inScope.length - truePos.length,
    recall: Number((recalled.size / gt.defects.length).toFixed(4)), precision: inScope.length ? Number((truePos.length / inScope.length).toFixed(4)) : null,
    recalledIds: [...recalled].sort(), outOfScope: scored.filter(f => f.match === 'out-of-scope').map(f => f.probeKey).slice(0, 40), falsePositiveSamples: inScope.filter(f => f.match === 'false-positive').slice(0, 10)};
}
const jobIds = [...m8Jobs.map(j => j.id), s.sessionId, ...(gateJob ? [gateJob.id] : [])];
const spend = reportRows<{usd: number; calls: number}>(`SELECT COALESCE(SUM(COALESCE(actual_usd,0)),0)::float AS usd, COUNT(*)::int AS calls FROM model_usage WHERE job_id = ANY(string_to_array(:'ids', ',')::uuid[])`, {ids: jobIds.join(',')})[0];
const arm1 = score(m8Findings);
const arm2 = score([...m8Findings, ...m9Confirmed]);
const gateStats = {candidates: candidates.length, confirmed: confirmed.size, unreproducible: verdicts.filter(v => !v.reproduced && !v.skipped).length,
  reproducibility3of3: verdicts.length ? Number((verdicts.filter(v => v.reproducedAttempts === 3).length / verdicts.length).toFixed(4)) : null};
const result = {
  suite: 'B', fixture: gt.fixture, groundTruth: manifest.suites.B.groundTruth, groundTruthSha256: manifest.suites.B.groundTruthSha256,
  startedAt: new Date(t0).toISOString(), durationSec: Math.round((Date.now() - t0) / 1000),
  arms: {
    'M8 baseline (engines only)': {...arm1, jobs: m8Jobs.map(j => ({id: j.id, engine: j.engine, status: j.status}))},
    'M9 full stack (engines + requirement oracles + clean-room gate)': {...arm2, gate: gateStats, gateJob: gateJob?.id ?? null},
  },
  m9: {stepLatencyMs: summarizeLatencies(stepLatencies), locatorHitRate: intentSteps ? Number((cacheHits / intentSteps).toFixed(4)) : null, intentSteps,
    citationAccuracy: 'not measured (no diagnose run in Suite B v1)', costUsd: spend.usd, modelCalls: spend.calls},
  oracleLog, verdicts,
};
fs.writeFileSync(path.join(outDir, 'ta-bench-suite-b.json'), JSON.stringify(result, null, 2));
const row = (name: string, a: any) => `| ${name} | ${a.recall} (${a.recalledIds.join(', ') || '—'}) | ${a.precision ?? '—'} | ${a.truePositives}/${a.inScopeReported} | ${a.outOfScope.length} |`;
const md = `# ta-bench scorecard — Suite B (${gt.fixture}, external portability fixture)

Generated ${new Date().toISOString()} · ground truth \`${manifest.suites.B.groundTruth}\` (sha256 \`${manifest.suites.B.groundTruthSha256.slice(0, 12)}…\`) · ${gt.defects.length} planted defects · run ${result.durationSec}s

| Arm | Recall (found) | Precision (in-scope) | TP / in-scope reported | Out-of-scope findings (unscored) |
|---|---|---|---|---|
${row('M8 baseline — engines only', arm1)}
${row('M9 full stack — + requirement oracles + clean-room gate', arm2)}

| M9 metric | Value |
|---|---|
| Clean-room gate | ${gateStats.confirmed} confirmed / ${gateStats.candidates} candidates, ${gateStats.unreproducible} unreproducible → flake_telemetry |
| 3/3 reproducibility (gated candidates) | ${gateStats.reproducibility3of3 ?? '—'} |
| Step latency p50 / p95 | ${result.m9.stepLatencyMs.p50} / ${result.m9.stepLatencyMs.p95} ms (${result.m9.stepLatencyMs.n} steps) |
| Locator cache hit rate (intent steps) | ${result.m9.locatorHitRate ?? '—'} (${intentSteps} steps) |
| Root-cause citation accuracy | ${result.m9.citationAccuracy} |
| Cost per confirmed bug | $${spend.usd.toFixed(4)} total (${spend.calls} model calls) |

**How to read this honestly.** The M9 arm's extra recall comes from requirement oracles written from
\`fixtures/ta-bench-shop/requirements.md\` (intended behaviour only, no defect locations) and run through the developer
session/MCP path; the M8 arm had no way to express those rules. Precision counts only catalog categories; out-of-scope
findings are real observations of the fixture (for example missing security headers) and are listed in the JSON.
`;
fs.writeFileSync(path.join(outDir, 'ta-bench-scorecard.md'), md);
console.log(md);

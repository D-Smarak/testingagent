#!/usr/bin/env tsx
/**
 * M7 live proof: the frozen golden suite graded through System One (`explabs/clef`) via the running coordinator's
 * admin `POST /api/v1/models/decide` (works before the coordinator image carrying `/models/decision-benchmark` is
 * rebuilt). Same mapping and scoring as `benchmarkDecisionModel`. Paced under the 10 RPM/model provider limit.
 *
 *   npx tsx scripts/phase-a/m7-clef-golden.ts [--model explabs/clef] [--out .state/reports/phase-a/M7/clef-golden-decision.json]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {adminApi} from '../../packages/cli/src/api.ts';
import {decisionAnswersAsArgs, goldenCaseAsDecision, scoreCase} from '../../packages/contracts/src/golden.ts';

const arg = (n: string, d: string) => (process.argv.includes('--' + n) ? process.argv[process.argv.indexOf('--' + n) + 1] : d);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const model = arg('model', 'explabs/clef');
const out = path.resolve(root, arg('out', '.state/reports/phase-a/M7/clef-golden-decision.json'));
const raw = fs.readFileSync(path.join(root, 'tests/golden/cases.json'));
const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
if (sha256 !== fs.readFileSync(path.join(root, 'tests/golden/cases.sha256'), 'utf8').trim()) throw Error('Golden suite changed; refusing');
const suite = JSON.parse(raw.toString());
const results: any[] = [];
for (const [i, c] of suite.cases.entries()) {
  if (i) await new Promise(r => setTimeout(r, 6500));
  const started = Date.now();
  try {
    const {state, questions} = goldenCaseAsDecision(c);
    const res = await adminApi('/models/decide', {model, state, questions}, 'POST', 90_000);
    const args = decisionAnswersAsArgs(res.answers);
    const conf = Object.fromEntries(Object.entries(res.answers ?? {}).map(([k, v]: any) => [k, Number(v?.probabilities?.[v?.choice] ?? v?.confidence ?? 0).toFixed(3)]));
    results.push({id: c.id, pass: scoreCase(c, args), answer: args, expected: c.expected, confidence: conf, ms: Date.now() - started,
      inputTokens: res.usage?.input_tokens ?? null, outputTokens: res.usage?.output_tokens ?? res.usage?.completion_tokens ?? null, latencyMs: res.testingagent?.latencyMs ?? null});
  } catch (e: any) {
    const error = String(e?.message ?? e).slice(0, 200);
    results.push({id: c.id, pass: false, inconclusive: /429|quota|rate.?limit|cooling|503|timeout|fetch failed/i.test(error), error, ms: Date.now() - started});
  }
  console.log(`${c.id}: ${results.at(-1).pass ? 'pass' : results.at(-1).inconclusive ? 'inconclusive' : 'fail'}`);
}
const conclusive = results.filter(r => !r.inconclusive);
const complete = conclusive.length === suite.cases.length;
const passed = results.filter(r => r.pass).length;
const lat = conclusive.map(r => r.latencyMs ?? r.ms).sort((a, b) => a - b);
const summary = {model, endpoint: '/v1/systemone via /api/v1/models/decide', suiteVersion: suite.version, suiteSha256: sha256, at: new Date().toISOString(),
  cases: results.length, ran: conclusive.length, complete, passed, score: complete ? Number((passed / suite.cases.length).toFixed(2)) : null,
  latencyMs: {p50: lat[Math.floor(lat.length / 2)] ?? null, p95: lat[Math.min(lat.length - 1, Math.floor(lat.length * 0.95))] ?? null},
  inputTokens: results.reduce((n, r) => n + (r.inputTokens ?? 0), 0), outputTokens: results.reduce((n, r) => n + (r.outputTokens ?? 0), 0), costUsd: 0, results};
fs.mkdirSync(path.dirname(out), {recursive: true});
fs.writeFileSync(out, JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify({model, score: summary.score, complete, passed, ran: summary.ran, latencyMs: summary.latencyMs, outputTokens: summary.outputTokens}, null, 2));

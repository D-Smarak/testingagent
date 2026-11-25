import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {root} from '../../packages/worker/src/config.ts';
import {decisionAnswersAsArgs, goldenCaseAsDecision, scoreCase} from '../../packages/contracts/src/index.ts';
import {benchmarkDecisionModel} from '../../apps/coordinator/src/services/model-probe.ts';

const raw = fs.readFileSync(path.join(root, 'tests/golden/cases.json'));
const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
const suite = {...JSON.parse(raw.toString()), sha256};

test('golden suite stays frozen (sha256 matches)', () => {
  assert.equal(sha256, fs.readFileSync(path.join(root, 'tests/golden/cases.sha256'), 'utf8').trim());
});

test('golden cases map onto System One choice questions without leaking evidence into criteria', () => {
  for (const c of suite.cases) {
    const {state, questions} = goldenCaseAsDecision(c);
    assert.equal(state.evidence, c.input);
    assert.deepEqual(Object.keys(questions).sort(), Object.keys(c.fields).sort());
    for (const q of Object.values(questions)) assert.ok(!JSON.stringify(q).includes(c.input.slice(0, 40)));
  }
  assert.deepEqual(decisionAnswersAsArgs({severity: {type: 'choice', choice: 'P0'}}), {severity: 'P0'});
});

test('decision benchmark scores, marks rate limits inconclusive, and stores results', async () => {
  const queries: any[] = [];
  const pool: any = {query: async (sql: string, params?: any[]) => (queries.push({sql, params}), {rows: []})};
  // An oracle decider that answers every case correctly, except case 3 which is rate limited.
  let n = 0;
  const decide: any = async (_job: null, body: any) => {
    n++;
    if (n === 3) throw Object.assign(Error('Experiential Labs free quota exhausted'), {statusCode: 429});
    const c = suite.cases.find((x: any) => x.input === body.state.evidence);
    return {answers: Object.fromEntries(Object.entries(c.expected).map(([f, v]: any) => [f, {type: 'choice', choice: v[0]}])), usage: {input_tokens: 400, output_tokens: 0}};
  };
  const r = await benchmarkDecisionModel(pool, 'explabs/clef', suite, {paceMs: 0, decide});
  assert.equal(r.cases, suite.cases.length);
  assert.equal(r.inconclusive, 1);
  assert.equal(r.complete, false);
  assert.equal(r.score, null, 'an incomplete run gets no comparable score');
  assert.equal(r.passed, suite.cases.length - 1);
  assert.equal(r.outputTokens, 0);
  assert.ok(queries.some(q => /decisionBenchmarks/.test(q.sql)));
  assert.ok(suite.cases.every((c: any) => scoreCase(c, Object.fromEntries(Object.entries(c.expected).map(([f, v]: any) => [f, v[0]])))));
});

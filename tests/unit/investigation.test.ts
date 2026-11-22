import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {decide, investigationInputSchema, investigationPlan, investigationRecipeSchema, safetyPolicySchema} from '../../packages/contracts/src/index.ts';
import {groundInvestigation, investigate} from '../../packages/worker/src/engines/investigate/index.ts';
import {evaluateOffline, metric} from '../../packages/worker/src/engines/investigate/probes.ts';
import {state} from '../../packages/worker/src/config.ts';
import {matrixMeasurements, matrixScreens} from '../../packages/worker/src/engines/flutter/matrix.ts';
import {balanceMinor} from '../../packages/worker/src/engines/api/race.ts';
import {fuzzCases} from '../../packages/worker/src/engines/api/fuzz.ts';
import {profileMetrics} from '../../packages/worker/src/engines/flutter/profile.ts';
import {checkAdbCommand} from '../../packages/worker/src/android/broker.ts';

const recipe = investigationRecipeSchema.parse({
  id: 'timing', question: 'Measure fixture request', match: [['fixture', 'request']],
  probes: [{kind: 'http', id: 'documents', path: '/fixture', method: 'GET', samples: 2, arrayAt: 'results'}],
});
const claim = {observationIds: ['fixture.duration'], interpretation: 'The response arrived after the fixture delay', verification: 'Repeat the same request', confidence: 'medium'};

test('investigation plans only reviewed recipes and refuses arbitrary probe input and origin-like paths', () => {
  assert.equal(investigationPlan([recipe], investigationInputSchema.parse({question: 'Can we time the fixture request?'}))?.id, 'timing');
  assert.equal(investigationPlan([recipe, {...recipe, id: 'ambiguous'}], {question: 'time the fixture request', deterministicOnly: true}), undefined);
  assert.throws(() => investigationInputSchema.parse({question: 'time this', probes: [{kind: 'command', argv: ['false']}]}));
  for (const url of ['https://example.test/', '//example.test/', '/\\example.test/', '/../health', '/%2e%2e/health'])
    assert.throws(() => investigationRecipeSchema.parse({...recipe, probes: [{...recipe.probes[0], path: url}]}));
  const settings = {productionEnabled: false}, safety = safetyPolicySchema.parse({});
  assert.ok(decide('local', safety, {engine: 'investigate'}, settings).allowed);
  assert.equal(decide('staging', safety, {engine: 'investigate'}, settings).allowed, false);
  assert.equal(decide('local', safety, {engine: 'investigate', mutatingHttp: true}, settings).allowed, false);
});

test('synthesis drops invented references and numerical claims and prevents a false answer', () => {
  const observations = [metric('fixture.duration', 'Fixture duration', 132, 'ms')];
  assert.equal(groundInvestigation({verdict: 'answered', claims: [claim]}, observations).status, 'answered');
  const falseNumber = {...claim, interpretation: 'It took 123 milliseconds'};
  const missing = {...claim, observationIds: ['imaginary']};
  const partial = groundInvestigation({verdict: 'answered', claims: [claim, falseNumber, missing]}, observations);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.rejectedClaims, 2);
  assert.deepEqual(partial.claims, [claim]);
  assert.equal(groundInvestigation({verdict: 'answered', claims: [missing]}, observations).status, 'inconclusive');
  assert.equal(groundInvestigation('model prose', observations).status, 'inconclusive');
});

test('synthesis retains cited exact values and expands only checked observation references', () => {
  const observations = [metric('fixture.duration', 'Fixture duration', 132, 'ms'),
    metric('fixture.frames', 'Flutter frames', 41, 'count')];
  const good = {...claim, interpretation: 'It took 132 milliseconds', verification: 'Repeat the measurement of {{fixture.duration}}'};
  const wrongUnit = {...claim, interpretation: 'The response contained 132 bytes'};
  const wrongId = {...claim, interpretation: 'Received {{fixture.frames}}'};
  const wrongCountKind = {...claim, observationIds: ['fixture.frames'], interpretation: 'Observed 41 requests'};
  const partial = groundInvestigation({verdict: 'answered', claims: [good, wrongUnit, wrongId, wrongCountKind]}, observations);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.rejectedClaims, 3);
  assert.deepEqual(partial.claims, [{...good, verification: 'Repeat the measurement of 132 ms'}]);
});

test('rate limits, overload and timeouts preserve deterministic measurements before the model starts', async () => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(request.method ?? '');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({results: [{password: 'SYNTHETIC_CANARY_STRING'}]}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    for (const status of [429, 503, 0]) {
      const id = randomUUID(), dir = path.join(state, 'spool', id);
      try {
        const result = await investigate({
          id, input: {question: recipe.question}, project: {investigations: [recipe]},
          environment: {name: 'local', kind: 'local', config: {origin: `http://127.0.0.1:${address.port}`}, safety: {maxRequestsPerMinute: 600}},
        }, undefined, {}, {
          open: async () => {
            const data = fs.readFileSync(path.join(dir, 'investigation-probes.json'), 'utf8');
            assert.equal(JSON.parse(data).probes[0].raw.samples.length, 2);
            assert.doesNotMatch(data, /SYNTHETIC_CANARY_STRING/);
            return {baseUrl: '', token: ''};
          },
          send: async (_, body) => {
            assert.equal(body.tool_choice.function.name, 'submit_investigation');
            return {ok: false, status, unavailable: true, error: 'synthetic gateway outcome'};
          },
        });
        assert.equal(result.status, 'blocked');
        assert.ok(!('assertions' in result));
        assert.equal(result.evidence.length, 2);
        assert.equal((result.details?.investigation as any).observations.find((o: any) => o.id === 'documents.records').value, 1);
        assert.match((result.details?.investigation as any).synthesisReason, status ? new RegExp(String(status)) : /timed out/);
      } finally {
        fs.rmSync(dir, {recursive: true, force: true});
      }
    }
    assert.deepEqual(seen, Array(6).fill('GET'));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('offline oracles detect receipt reversal and calculate integer half-up tax', () => {
  const result = evaluateOffline({id: 'fixture', kind: 'offline', cases: [
    {kind: 'monotonic-status', name: 'stale', order: ['sent', 'delivered'], observed: ['sent', 'delivered', 'sent'], expectedRegressions: 1},
    {kind: 'basis-points', name: 'round-up', baseMinor: 50, basisPoints: 1300, expectedMinor: 7},
  ]});
  assert.deepEqual(result.map(r => [r.value, r.matches]), [[1, true], [7, true]]);
});

test('wallet balance parsing preserves exact minor units and rejects unexpected formats', () => {
  assert.equal(balanceMinor('13.0050', 4), 130050);
  assert.equal(balanceMinor('-0.05', 2), -5);
  assert.equal(balanceMinor(100, 2), 10000);
  for (const value of ['1e2', '1.009', '0x12', Infinity, '99999999999999.9999', undefined])
    assert.equal(balanceMinor(value, 2), undefined);
});

test('JUnit coverage keeps skipped and failed cases distinct from passing cases', () => {
  const xml = '<testsuite><testcase name="GET /x"/><testcase name="GET /y"><skipped reason="unreachable"/></testcase>' +
    '<testcase name="GET /z"><failure/></testcase></testsuite>';
  assert.deepEqual(fuzzCases(xml), [
    {name: 'GET /x', body: ''}, {name: 'GET /y', body: '<skipped reason="unreachable"/>'}, {name: 'GET /z', body: '<failure/>'},
  ]);
  assert.deepEqual(fuzzCases('<testsuite/>'), []);
});

test('Android profiling retains only package-scoped frame, memory and CPU measurements', () => {
  const logs = '100.100 77 77 I flutter : TA_FRAME_PHASES_US 8000,12000,20000\n' +
    '98.110 77 77 I flutter : TA_FRAME_PHASES_US 99000,99000,99000\n';
  const measurements = profileMetrics({logs, since: 100, memory: 'TOTAL PSS: 21400 TOTAL RSS: 33000',
    top: {pid: '77', output: 'PID USER %CPU %MEM NAME\n80 other 99.0 5.4 harmless\n77 selected 21.3 0.4 approved'}});
  assert.deepEqual(measurements, {frames: 1, buildP95Ms: 8, rasterP95Ms: 12, totalP95Ms: 20, pssKiB: 21400, cpuPercent: 21.3,
    timeline: [{offsetMs: 100, buildUs: 8000, rasterUs: 12000, totalUs: 20000}]});
  const sortedTop = 'PID USER PR NI VIRT RES SHR S[%CPU] %MEM TIME+ ARGS\n' +
    '77 selected 10 -10 36G 641M 323M S 0.0 25.9 0:08.37 approved\n' +
    '80 other 10 -10 36G 641M 323M S 99.0 25.9 0:08.37 harmless';
  assert.equal(profileMetrics({logs, since: 100, memory: '', top: {pid: '77', output: sortedTop}}).cpuPercent, 0);
  const allowed = 'internal.testingagent.pilot';
  assert.doesNotThrow(() => checkAdbCommand(['shell', 'dumpsys', 'meminfo', allowed], allowed));
  assert.throws(() => checkAdbCommand(['shell', 'dumpsys', 'meminfo', 'com.android.settings'], allowed));
  assert.throws(() => checkAdbCommand(['shell', 'top', '-p', '77'], allowed));
});

test('Flutter registry preserves both sign-in variants and validates geometry against expected cases', () => {
  assert.deepEqual(matrixScreens(['sign-in', {id: 'overview', keyboard: false}], true, undefined), {
    'sign-in': ['closed', 'open'], overview: ['closed'],
  });
  assert.throws(() => matrixScreens(['sign-in', {id: 'sign-in', keyboard: false}], true, undefined));
  assert.throws(() => matrixScreens(['sign-in'], true, ['unknown']));
  const geometry = {test: 'TA|overview|profile|1|closed', label: 'comment', targetWidth: 48, targetHeight: 48, semanticsWidth: 48, semanticsHeight: 48, minimum: 48};
  const output = [geometry, {...geometry, test: 'wrong'}, {...geometry, targetWidth: -1}].map(value =>
    JSON.stringify({type: 'print', message: 'TA_GEOMETRY ' + JSON.stringify(value)})).join('\n');
  assert.deepEqual(matrixMeasurements(output, new Set([geometry.test])), [geometry]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createDevMcp, untrusted} from '../../packages/integrations/src/dev-mcp.ts';

const runId = '10337915-4e29-42a0-bc8a-4df935f66942';
const runPath = '/test-runs/' + runId;
const tools = ['ta_list_projects', 'ta_list_tests', 'ta_plan_tests', 'ta_start_tests', 'ta_get_test_run', 'ta_get_findings', 'ta_stop_tests', 'ta_resume_tests'];
const invoke = async (mcp: ReturnType<typeof createDevMcp>, name: string, args: object = {}) => {
  const reply = JSON.parse((await mcp.handle(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}})))!);
  const text: string = reply.result.content[0].text;
  if (reply.result.isError) return {error: text};
  assert.doesNotMatch(text, /truncated="true"/);
  return JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n')));
};

test('local MCP discovers, plans, starts, follows, stops, and resumes with a fake coordinator', async () => {
  const calls: [string, string, unknown, number | undefined][] = [];
  let reads = 0;
  const running = {id: runId, project: 'app', status: 'running', result: null, items: [{status: 'running', environment: 'lab'}]};
  const config = {
    environments: [{name: 'lab', kind: 'local', accounts: ['private']}, {name: 'live', kind: 'production'}],
    targets: [{id: 'web', kind: 'web', environment: 'lab', secrets: ['private']}],
  };
  const mcp = createDevMcp({root: process.cwd(), sleep: async () => {}, call: async (method, url, body, timeout) => {
    calls.push([method, url, body, timeout]);
    if (url === '/projects') return [{name: 'app', config}, {name: 'fixtures', config: {...config, bench: {defects: ['the answer']}}}];
    if (url === '/test-types?project=app') return [{id: 1, key: 'smoke', name: 'Smoke', group: 'core', state: 'working', engine: 'web', proofs: {private: true}}];
    if (url === '/test-runs/plan') return {project: 'app', mode: 'types', totals: {run: 1}, items: [{testType: 'smoke', action: 'run', input: {private: true}}]};
    if (url === '/test-runs' || url === runPath + '/resume') return running;
    if (url === runPath + '/stop') return {...running, status: 'stopped'};
    if (url === runPath) return reads++ ? {...running, status: 'finished', result: 'passed'} : running;
    assert.fail('Unexpected call ' + url);
  }});
  const remote = createDevMcp({root: process.cwd(), toolset: 'developer', call: async () => assert.fail()});
  assert.ok(tools.every(name => mcp.tools.includes(name) && !remote.tools.includes(name)));
  // A bench project is listed like any other, but its planted defects stay private.
  assert.deepEqual(await invoke(mcp, 'ta_list_projects'), ['app', 'fixtures'].map(name => ({name, environments: [{name: 'lab', kind: 'local'}, {name: 'live', kind: 'production'}],
    targets: [{id: 'web', kind: 'web', environment: 'lab'}]})));
  assert.deepEqual(await invoke(mcp, 'ta_list_tests', {project: 'app'}), [{id: 1, key: 'smoke', name: 'Smoke', group: 'core', state: 'working', engine: 'web'}]);

  const request = {project: 'app', environment: 'lab', select: {mode: 'types', types: ['smoke']}};
  assert.deepEqual((await invoke(mcp, 'ta_plan_tests', request)).items, [{testType: 'smoke', action: 'run'}]);
  assert.equal((await invoke(mcp, 'ta_start_tests', request)).id, runId);
  assert.deepEqual(calls.filter(([method]) => method === 'POST').map(([method, url, body]) => [method, url, body]), [
    ['POST', '/test-runs/plan', {...request, input: {}}], ['POST', '/test-runs', {...request, input: {}}],
  ]);
  assert.equal((await invoke(mcp, 'ta_get_test_run', {runId, waitSec: 2})).result, 'passed');
  assert.equal(reads, 2);
  assert.ok(calls.filter(([, url]) => url === runPath).every(([, , , timeout]) => timeout! <= 2000));
  assert.ok((await invoke(mcp, 'ta_get_test_run', {runId, waitSec: 51})).error);
  assert.equal((await invoke(mcp, 'ta_stop_tests', {runId})).status, 'stopped');
  assert.equal((await invoke(mcp, 'ta_resume_tests', {runId})).status, 'running');
  const mutations = calls.filter(([method]) => method === 'POST').length;
  for (const name of ['ta_plan_tests', 'ta_start_tests']) {
    assert.match((await invoke(mcp, name, {...request, environment: 'live'})).error, /production/i);
    assert.match((await invoke(mcp, name, {...request, compare: {environment: 'live'}})).error, /production/i);
  }
  config.environments[0].kind = 'production';
  assert.match((await invoke(mcp, 'ta_resume_tests', {runId})).error, /production/i);
  assert.equal(calls.filter(([method]) => method === 'POST').length, mutations);
});

test('findings pages fit the evidence budget and let callers read every row', async () => {
  const findings = Array.from({length: 14}, (_, n) => ({title: 'Finding ' + n, defectClass: 'http-5xx', location: '/', severity: 'P2',
    jobIds: [runId], targets: ['web'], testTypes: ['smoke'], actual: 'a'.repeat(n === 0 ? 35_000 : 4000) + '＂', incident: null, occurrences: 1}));
  const unanswered = [{testType: 'unit', reason: 'No result'}];
  const mcp = createDevMcp({root: process.cwd(), call: async (method, url) => {
    assert.deepEqual([method, url], ['GET', runPath + '/findings']);
    return {runId, status: 'finished', result: 'failed', occurrences: findings.length, findings, unanswered};
  }});
  const rows = [], missing = [];
  let offset = 0;
  for (;;) {
    const page = await invoke(mcp, 'ta_get_findings', {runId, offset, limit: 50});
    assert.equal(page.totalFindings, findings.length);
    assert.equal(page.totalUnanswered, unanswered.length);
    if (!offset) {
      assert.equal(page.detailTruncated, true);
      assert.match(page.fullDetails, /test-runs findings/);
    }
    rows.push(...page.findings.map((f: {title: string}) => f.title));
    missing.push(...page.unanswered);
    if (page.nextOffset === null) break;
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.deepEqual(rows, findings.map(f => f.title));
  assert.deepEqual(missing, unanswered);
});

test('a key that ends with a secret word is hidden too', () => {
  const text = untrusted({accessToken: 'abcd1234', client_secret: 'abcd1234', nested: [{userPassword: 'abcd1234'}], totalTokens: 1234}, 'x');
  assert.doesNotMatch(text, /abcd1234/);
  assert.match(text, /1234/);
});

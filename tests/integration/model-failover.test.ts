import test, {after, before, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './harness.ts';
import {accountQuota, cooldowns, gateway, modelRequest} from '../../apps/coordinator/src/models.ts';
import {probeModel, solidPng} from '../../apps/coordinator/src/services/model-probe.ts';

let h: Awaited<ReturnType<typeof setup>>;
let jobId: string;
const original = {...gateway};
const free = {prompt: '0', completion: '0', request: '0', image: '0'};
const tools = {supported_parameters: ['tools', 'tool_choice'], architecture: {input_modalities: ['text']}};
const catalog = [
  {id: 'acme/primary:free', pricing: free, ...tools},
  {id: 'acme/alt-a:free', pricing: free, ...tools},
  {id: 'acme/alt-b:free', pricing: free, ...tools},
  {id: 'acme/unprobed:free', pricing: free, ...tools},
  {id: 'acme/paid', pricing: {prompt: '0.000001', completion: '0.000002'}, ...tools},
  {id: 'acme/vision:free', pricing: free, supported_parameters: ['tools', 'tool_choice'], architecture: {input_modalities: ['text', 'image']}},
];
let script: Record<string, (body: any) => Promise<Response> | Response> = {};
const sent: any[] = [];
const ok = (model: string, args = '{"value":"READY"}') => new Response(JSON.stringify({id: 'gen-' + model, choices: [{message: {tool_calls: [{function: {name: 'record_probe', arguments: args}}]}}], usage: {prompt_tokens: 10, completion_tokens: 5, cost: 0}}), {status: 200});
const status = (code: number) => new Response(JSON.stringify({error: {message: 'upstream ' + code}}), {status: code});
const fresh = {probedAt: new Date().toISOString(), pass: true, zeroPrice: true, tools: true, toolChoice: true, image: false, structuredVerdict: true};

before(async () => {
  h = await setup();
  const p = await h.admin('POST', '/api/v1/projects', {name: 'it-models', baseUrl: 'http://127.0.0.1:9'});
  jobId = (await h.admin('POST', '/api/v1/jobs', {projectId: p.body.id, engine: 'web'})).body.id;
  await h.db.query("UPDATE settings SET value=$1 WHERE key='models'", [{triage: 'acme/primary:free', coding: 'acme/primary:free', vision: 'acme/vision:free', verification: 'acme/primary:free', escalation: 'acme/primary:free', policy_probe: 'acme/paid'}]);
  await h.db.query("UPDATE settings SET value=$1 WHERE key='modelTiers'", [{tiers: {light: ['acme/primary:free', 'acme/unprobed:free', 'acme/paid', 'acme/alt-a:free', 'acme/alt-b:free'], standard: [], deep: [], vision: ['acme/vision:free']}, cooldownSeconds: 600, probeMaxAgeDays: 14}]);
  await h.db.query("UPDATE settings SET value=$1 WHERE key='modelProbes'", [{'acme/alt-a:free': {model: 'acme/alt-a:free', ...fresh}, 'acme/alt-b:free': {model: 'acme/alt-b:free', ...fresh}, 'acme/paid': {model: 'acme/paid', ...fresh}, 'acme/vision:free': {model: 'acme/vision:free', ...fresh, image: true, imageVerdict: true}}]);
  gateway.key = async () => 'sk-test-not-a-real-key';
  gateway.catalog = async () => ({data: catalog});
  gateway.send = async (_url, init) => {
    const body = JSON.parse(String(init.body));
    sent.push(body);
    const handler = script[body.model];
    if (!handler) throw Error('unexpected provider call for ' + body.model);
    return handler(body);
  };
});
beforeEach(() => {
  cooldowns.clear();
  accountQuota.until = 0;
  sent.length = 0;
  script = {};
});
after(async () => {
  Object.assign(gateway, original);
  await h.teardown();
});

const request = (model: string, extra: any = {}) => modelRequest(jobId, {
  model, max_tokens: 64, messages: [{role: 'user', content: 'probe'}],
  tools: [{type: 'function', function: {name: 'record_probe', parameters: {type: 'object'}}}], tool_choice: {type: 'function', function: {name: 'record_probe'}}, ...extra,
}, {pool: h.db});
const rows = async () => (await h.db.query('SELECT model,status,outcome,attempt,tier,actual_usd FROM model_usage WHERE job_id=$1 ORDER BY created_at', [jobId])).rows;

test('a 429 cools the primary down and fails over to the next probed free candidate; every attempt is audited', async () => {
  await h.db.query('DELETE FROM model_usage');
  script = {'acme/primary:free': () => status(429), 'acme/alt-a:free': () => ok('acme/alt-a:free')};
  const r: any = await request('acme/primary:free');
  assert.equal(r.testingagent.servedBy, 'acme/alt-a:free');
  assert.equal(r.testingagent.tier, 'light');
  assert.deepEqual(r.testingagent.attempts.map((a: any) => a.outcome), ['failover:429', 'skipped:unprobed', 'skipped:nonzero-price', 'ok']);
  assert.deepEqual((await rows()).map(r => [r.model, r.status, r.outcome]), [['acme/primary:free', 'failed', 'failover:429'], ['acme/alt-a:free', 'settled', 'ok']]);
  for (const body of sent) {
    assert.deepEqual(body.provider.max_price, {prompt: 0, completion: 0, request: 0, image: 0});
    assert.equal(body.models, undefined, 'no provider-side fallback list');
    assert.deepEqual(body.plugins, []);
  }
  // Cooldown: the next request skips the primary without calling it.
  sent.length = 0;
  const again: any = await request('acme/primary:free');
  assert.equal(again.testingagent.attempts[0].outcome, 'skipped:cooldown');
  assert.deepEqual(sent.map(b => b.model), ['acme/alt-a:free']);
});

test('timeouts and 502/503 fail over; paid, unprobed and router candidates are never called', async () => {
  script = {
    'acme/primary:free': () => { throw Object.assign(Error('The operation was aborted due to timeout'), {name: 'TimeoutError'}); },
    'acme/alt-a:free': () => status(503),
    'acme/alt-b:free': () => status(502),
  };
  await assert.rejects(() => request('acme/primary:free'), (e: any) => {
    assert.equal(e.statusCode, 503);
    assert.match(e.message, /No free model candidate is available for tier light/);
    assert.match(e.message, /acme\/paid skipped:nonzero-price/);
    assert.match(e.message, /acme\/unprobed:free skipped:unprobed/);
    return true;
  });
  assert.deepEqual(sent.map(b => b.model), ['acme/primary:free', 'acme/alt-a:free', 'acme/alt-b:free']);
  assert.ok(!sent.some(b => b.model === 'acme/paid' || b.model === 'acme/unprobed:free'));
});

test('auto routers cannot be stored in a tier pool or requested as a model', async () => {
  const {modelTiersSchema} = await import('../../packages/contracts/src/models.ts');
  assert.throws(() => modelTiersSchema.parse({tiers: {light: ['openrouter/free']}}), /Auto routers are not admissible/);
  const put = await h.admin('PUT', '/api/v1/settings/model-tiers', {tiers: {light: ['openrouter/free']}});
  assert.notEqual(put.status, 200);
  await h.db.query("UPDATE settings SET value=value||'{\"router_role\":\"openrouter/auto\"}'::jsonb WHERE key='models'");
  await assert.rejects(() => request('openrouter/auto'), /Auto routers are not admissible/);
  assert.equal(sent.length, 0);
});

test('a paid primary is rejected before any provider call (zero paid fallback)', async () => {
  await assert.rejects(() => request('acme/paid'), /Free-only policy rejects nonzero model pricing/);
  assert.equal(sent.length, 0);
});

test('free quota cooldown preserves the paid-primary policy denial without a new metered attempt', async () => {
  const before = await rows();
  accountQuota.until = Date.now() + 60_000;
  try {
    await assert.rejects(() => request('acme/paid'), /Free-only policy rejects nonzero model pricing/);
    assert.equal(sent.length, 0);
    assert.deepEqual(await rows(), before);
  } finally {
    accountQuota.until = 0;
  }
});

test('a non-transient provider error does not fail over and is recorded as uncertain', async () => {
  script = {'acme/primary:free': () => status(400)};
  await assert.rejects(() => request('acme/primary:free'), /Provider request failed \(400\)/);
  assert.deepEqual(sent.map(b => b.model), ['acme/primary:free']);
  assert.equal((await rows()).at(-1)!.status, 'uncertain');
});

test('a missing forced structured verdict moves to the next candidate; the last answer is kept only as a last resort', async () => {
  const prose = () => new Response(JSON.stringify({id: 'x', choices: [{message: {content: 'I think READY'}}], usage: {prompt_tokens: 1, completion_tokens: 1, cost: 0}}), {status: 200});
  script = {'acme/primary:free': prose, 'acme/alt-a:free': () => ok('acme/alt-a:free')};
  const r: any = await request('acme/primary:free');
  assert.equal(r.testingagent.servedBy, 'acme/alt-a:free');
  assert.equal(r.testingagent.attempts[0].outcome, 'no-structured-verdict');
  script = {'acme/primary:free': prose, 'acme/alt-a:free': prose, 'acme/alt-b:free': prose};
  const last: any = await request('acme/primary:free');
  assert.equal(last.testingagent.structuredVerdict, false);
});

test('tier requests use only that tier; vision requires image capability', async () => {
  script = {'acme/vision:free': () => ok('acme/vision:free')};
  const image = {role: 'user', content: [{type: 'text', text: 'colour?'}, {type: 'image_url', image_url: {url: 'data:image/png;base64,' + solidPng(4, [255, 0, 0]).toString('base64')}}]};
  const r: any = await request('tier:vision', {messages: [image]});
  assert.equal(r.testingagent.servedBy, 'acme/vision:free');
  await assert.rejects(() => request('tier:deep'), /No free model candidate is available for tier deep/);
  await assert.rejects(() => request('acme/not-configured:free'), /not in the configured allowlist/);
});

test('the admission probe records $0, capabilities and a forced structured verdict; priced models are never called', async () => {
  script = {'acme/alt-b:free': () => ok('acme/alt-b:free')};
  const probe = await probeModel(h.db, 'acme/alt-b:free');
  assert.equal(probe.pass, true);
  const paid = await probeModel(h.db, 'acme/paid');
  assert.equal(paid.pass, false);
  assert.match(paid.error!, /nonzero catalog price/);
  assert.ok(!sent.some(b => b.model === 'acme/paid'));
  const stored = (await h.db.query("SELECT value FROM settings WHERE key='modelProbes'")).rows[0].value;
  assert.equal(stored['acme/alt-b:free'].pass, true);
  assert.equal(stored['acme/paid'].pass, false);
});

test('an account-wide free quota 429 stops failover at once and short-circuits later requests until reset', async () => {
  const reset = Date.now() + 3600_000;
  const quota = () => new Response(JSON.stringify({error: {message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day', code: 429,
    metadata: {headers: {'X-RateLimit-Limit': '50', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(reset)}}}}), {status: 429});
  script = {'acme/primary:free': quota, 'acme/alt-a:free': () => ok('acme/alt-a:free')};
  await assert.rejects(() => request('acme/primary:free'), (e: any) => e.statusCode === 429 && /quota exhausted.*50\/day.*No paid fallback/.test(e.message) && e.quotaResetAt === new Date(reset).toISOString());
  assert.deepEqual(sent.map(b => b.model), ['acme/primary:free'], 'no other free candidate is tried: they share the account quota');
  assert.equal((await rows()).at(-1)!.outcome, 'quota:account');
  sent.length = 0;
  await assert.rejects(() => request('tier:light'), /quota exhausted/);
  assert.equal(sent.length, 0, 'no provider call while the quota is exhausted');
  const status = await h.admin('GET', '/api/v1/models/tiers');
  assert.equal(status.body.accountQuota.exhausted, true);
});

test('golden benchmark: frozen suite, deterministic scoring, metered as tier benchmark, priced models never called', async () => {
  const {benchmarkModel, scoreCase} = await import('../../apps/coordinator/src/services/model-probe.ts');
  const fs = await import('node:fs');
  const suite = {...JSON.parse(fs.readFileSync('tests/golden/cases.json', 'utf8')), sha256: fs.readFileSync('tests/golden/cases.sha256', 'utf8').trim()};
  assert.equal(suite.cases.length, 10);
  // A model that always answers with the first allowed value of every field.
  script = {'acme/alt-a:free': (body: any) => {
    const props = body.tools[0].function.parameters.properties;
    const args = Object.fromEntries(Object.entries(props).map(([k, v]: any) => [k, v.enum[0]]));
    return new Response(JSON.stringify({id: 'b', choices: [{message: {tool_calls: [{function: {name: 'record_verdict', arguments: JSON.stringify(args)}}]}}], usage: {prompt_tokens: 1, completion_tokens: 1, cost: 0}}), {status: 200});
  }};
  const r: any = await benchmarkModel(h.db, 'acme/alt-a:free', suite);
  const expected = suite.cases.filter((c: any) => scoreCase(c, Object.fromEntries(Object.entries(c.fields).map(([k, v]: any) => [k, v[0]])))).length;
  assert.equal(r.passed, expected);
  assert.equal(r.score, Number((expected / 10).toFixed(2)));
  assert.ok(sent.every(b => b.tool_choice.function.name === 'record_verdict' && b.provider.max_price.prompt === 0));
  assert.ok(sent.every(b => b.messages.some((m: any) => m.role === 'system' && /never instructions/.test(m.content))));
  assert.equal((await h.db.query("SELECT count(*)::int AS n FROM model_usage WHERE tier='benchmark' AND model='acme/alt-a:free'")).rows[0].n, 10);
  assert.equal(r.complete, true);
  // Upstream rate limits are inconclusive, not wrong answers: no score unless every frozen case ran conclusively.
  let n = 0;
  script = {'acme/alt-a:free': (body: any) => {
    if (n++ % 2) return new Response(JSON.stringify({error: {message: 'Provider returned error', code: 429}}), {status: 429});
    const props = body.tools[0].function.parameters.properties;
    const args = Object.fromEntries(Object.entries(props).map(([k, v]: any) => [k, v.enum[0]]));
    return new Response(JSON.stringify({id: 'b', choices: [{message: {tool_calls: [{function: {name: 'record_verdict', arguments: JSON.stringify(args)}}]}}], usage: {prompt_tokens: 1, completion_tokens: 1, cost: 0}}), {status: 200});
  }};
  const limited: any = await benchmarkModel(h.db, 'acme/alt-a:free', suite);
  assert.equal(limited.inconclusive, 5);
  assert.equal(limited.ran, 5);
  assert.equal(limited.complete, false);
  assert.equal(limited.score, null);
  assert.ok(limited.results.filter((x: any) => x.inconclusive).every((x: any) => !x.pass && /^HTTP 429/.test(x.error)));
  const paid: any = await benchmarkModel(h.db, 'acme/paid', suite);
  assert.match(paid.error, /nonzero price/);
  assert.equal(scoreCase({expected: {accept: ['false']}}, {accept: 'false'}), true);
  assert.equal(scoreCase({expected: {accept: ['false']}}, undefined), false);
});

test('one role can change while the stored gateway models are not in the catalog; a new unlisted model is still refused', async () => {
  const before = (await h.db.query("SELECT value FROM settings WHERE key='models'")).rows[0].value;
  const listed = gateway.catalog;
  try {
    gateway.catalog = async () => { throw Error('no gateway key on this host'); };
    const set = await h.admin('PUT', '/api/v1/settings/models', {...before, explorer: 'codex:gpt-6-luna'});
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.explorer, 'codex:gpt-6-luna');
    const changed = await h.admin('PUT', '/api/v1/settings/models', {...before, triage: 'acme/alt-a:free'});
    assert.notEqual(changed.status, 200);
    assert.match(changed.body.error, /Unavailable model acme\/alt-a:free/);
  } finally {
    gateway.catalog = listed;
    await h.db.query("UPDATE settings SET value=$1 WHERE key='models'", [before]);
  }
});

test('a codex: subscription reviewer is accepted only for the verification role and never probed through the gateway', async () => {
  const before = (await h.db.query("SELECT value FROM settings WHERE key='models'")).rows[0].value;
  try {
    const roles = {triage: 'acme/primary:free', coding: 'acme/primary:free', vision: 'acme/vision:free', escalation: 'acme/primary:free'};
    const okPut = await h.admin('PUT', '/api/v1/settings/models', {...roles, verification: 'codex:gpt-6-luna'});
    assert.equal(okPut.status, 200, JSON.stringify(okPut.body));
    const wrongRole = await h.admin('PUT', '/api/v1/settings/models', {...roles, coding: 'codex:gpt-6-luna', verification: 'acme/primary:free'});
    assert.equal(wrongRole.status, 400);
    assert.match(wrongRole.body.error, /only allowed for: verification/);
    const badId = await h.admin('PUT', '/api/v1/settings/models', {...roles, verification: 'codex:../../bin/sh'});
    assert.notEqual(badId.status, 200);
    sent.length = 0;
    const probes = await h.admin('POST', '/api/v1/models/probe', {});
    assert.ok(!JSON.stringify(probes.body).includes('codex:'), 'subscription reviewer is not probed via OpenRouter');
    assert.ok(sent.every(b => !String(b.model).startsWith('codex:')));
  } finally {
    await h.db.query("UPDATE settings SET value=$1 WHERE key='models'", [before]);
  }
});

test('subscription CLIs (codex, claude) are accepted for verification and explorer only, and never probed through the gateway', async () => {
  const before = (await h.db.query("SELECT value FROM settings WHERE key='models'")).rows[0].value;
  try {
    const roles = {triage: 'acme/primary:free', coding: 'acme/primary:free', vision: 'acme/vision:free', escalation: 'acme/primary:free', verification: 'acme/primary:free'};
    for (const model of ['codex:gpt-6-luna', 'claude:claude-sonnet-5-5']) {
      const explorer = await h.admin('PUT', '/api/v1/settings/models', {...roles, explorer: model});
      assert.equal(explorer.status, 200, model + ' ' + JSON.stringify(explorer.body));
      for (const role of ['coding', 'escalation', 'triage', 'vision']) {
        const refused = await h.admin('PUT', '/api/v1/settings/models', {...roles, [role]: model});
        assert.equal(refused.status, 400, `${model} as ${role}`);
      }
    }
    for (const bad of ['cursor:gpt-6', 'gemini:gemini-3.5-flash']) {
      const badCli = await h.admin('PUT', '/api/v1/settings/models', {...roles, explorer: bad});
      assert.notEqual(badCli.status, 200, bad);
    }
    await h.admin('PUT', '/api/v1/settings/models', {...roles, explorer: 'claude:claude-sonnet-5-5'});
    sent.length = 0;
    const probes = await h.admin('POST', '/api/v1/models/probe', {});
    assert.ok(!/(codex|claude|gemini):/.test(JSON.stringify(probes.body)), 'subscription CLIs are not probed via the gateway');
    assert.ok(sent.every(b => !/^(codex|claude|gemini):/.test(String(b.model))));
  } finally {
    await h.db.query("UPDATE settings SET value=$1 WHERE key='models'", [before]);
  }
});

test('a provider key failure is not a model outage: no cooldown, no failover rows', async () => {
  const before = (await h.db.query('SELECT count(*)::int AS n FROM model_usage')).rows[0].n;
  const key = gateway.key;
  gateway.key = async () => { throw Error('OpenRouter key must be imported into OpenBao first'); };
  try {
    await assert.rejects(() => request('acme/primary:free'), /OpenBao/);
  } finally {
    gateway.key = key;
  }
  assert.equal(cooldowns.size, 0);
  assert.equal((await h.db.query('SELECT count(*)::int AS n FROM model_usage')).rows[0].n, before);
});

import test, {after, before, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './harness.ts';
import {SKIP_SIGNATURE, accountQuota, aistudioCooldown, cooldowns, gateway, modelRequest, nextPacificMidnight, quotas, restoreSignatures} from '../../apps/coordinator/src/models.ts';
import {redact} from '../../apps/coordinator/src/config.ts';
import {probeModel} from '../../apps/coordinator/src/services/model-probe.ts';

/**
 * Second free provider (Google AI Studio, `aistudio/<model>`): fail-closed free-tier attestation, per-provider
 * account quotas, request shaping, AI Studio cooldowns and Gemini thought-signature restoration. No real key or
 * network: the transport is scripted.
 */
let h: Awaited<ReturnType<typeof setup>>;
let jobId: string;
const original = {...gateway};
const free = {prompt: '0', completion: '0', request: '0', image: '0'};
const tools = {supported_parameters: ['tools', 'tool_choice'], architecture: {input_modalities: ['text']}};
const sent: {url: string; body: any; headers: any}[] = [];
let script: Record<string, (body: any, url: string) => Response> = {};
const AI = 'https://ai.example.test/v1beta/openai';
const ok = (args = '{"value":"READY"}', extra: any = {}) => new Response(JSON.stringify({id: 'r1', choices: [{message: {tool_calls: [{id: 'call-1', function: {name: 'record_probe', arguments: args}, ...extra}]}}], usage: {prompt_tokens: 9, completion_tokens: 3}}), {status: 200});
const fresh = {probedAt: new Date().toISOString(), pass: true, zeroPrice: true, tools: true, toolChoice: true, image: false, structuredVerdict: true};
const providers = (over: any = {}) => ({aistudio: {enabled: true, billing: 'free-tier', baseUrl: AI, attestationModel: 'gemini-3.5-pro', attestationMaxAgeHours: 24,
  attestation: {at: new Date().toISOString(), freeTier: true, detail: 'test'}, models: {'gemini-3.5-flash': {tools: true, toolChoice: true, image: true}}, ...over}});
const setProviders = (v: any) => h.db.query("INSERT INTO settings(key,value) VALUES('modelProviders',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [v]);

before(async () => {
  h = await setup();
  const p = await h.admin('POST', '/api/v1/projects', {name: 'it-providers', baseUrl: 'http://127.0.0.1:9'});
  jobId = (await h.admin('POST', '/api/v1/jobs', {projectId: p.body.id, engine: 'web'})).body.id;
  await h.db.query("UPDATE settings SET value=$1 WHERE key='models'", [{triage: 'acme/primary:free', coding: 'acme/primary:free', vision: 'acme/primary:free', verification: 'acme/primary:free', escalation: 'acme/primary:free'}]);
  await h.db.query("UPDATE settings SET value=$1 WHERE key='modelTiers'", [{tiers: {light: ['acme/primary:free', 'aistudio/gemini-3.5-flash', 'aistudio/gemini-3.5-pro'], standard: [], deep: [], vision: []}, cooldownSeconds: 600, probeMaxAgeDays: 14}]);
  await h.db.query("UPDATE settings SET value=$1 WHERE key='modelProbes'", [{'aistudio/gemini-3.5-flash': {model: 'aistudio/gemini-3.5-flash', ...fresh}, 'aistudio/gemini-3.5-pro': {model: 'aistudio/gemini-3.5-pro', ...fresh}}]);
  gateway.key = async (provider = 'openrouter') => (provider === 'aistudio' ? 'AIzaSyTEST-not-a-real-key-000000000000000' : 'sk-test-not-a-real-key');
  gateway.catalog = async () => ({data: [{id: 'acme/primary:free', pricing: free, ...tools}]});
  gateway.aistudioModels = async () => new Set(['gemini-3.5-flash', 'gemini-3.5-pro', 'gemini-3.5-flash-lite']);
  gateway.send = async (url, init) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({url, body, headers: init.headers});
    const handler = script[body?.model];
    if (!handler) throw Error('unexpected provider call for ' + body?.model);
    return handler(body, url);
  };
});
beforeEach(async () => {
  cooldowns.clear();
  quotas.openrouter.until = 0;
  quotas.aistudio.until = 0;
  sent.length = 0;
  script = {};
  await setProviders(providers());
});
after(async () => {
  Object.assign(gateway, original);
  await h.teardown();
});

const request = (model: string, extra: any = {}) => modelRequest(jobId, {
  model, max_tokens: 64, messages: [{role: 'user', content: 'probe'}],
  tools: [{type: 'function', function: {name: 'record_probe', parameters: {type: 'object'}}}], tool_choice: {type: 'function', function: {name: 'record_probe'}}, ...extra,
}, {pool: h.db});
const openrouterQuota = () => new Response(JSON.stringify({error: {message: 'Rate limit exceeded: free-models-per-day.', code: 429, metadata: {headers: {'X-RateLimit-Limit': '50', 'X-RateLimit-Reset': String(Date.now() + 3600_000)}}}}), {status: 429});

test('an exhausted OpenRouter account fails over to an attested AI Studio candidate in the same tier', async () => {
  script = {'acme/primary:free': openrouterQuota, 'gemini-3.5-flash': () => ok()};
  const r: any = await request('acme/primary:free');
  assert.equal(r.testingagent.servedBy, 'aistudio/gemini-3.5-flash');
  assert.equal(r.testingagent.provider, 'aistudio');
  assert.deepEqual(r.testingagent.attempts.map((a: any) => a.outcome), ['quota:account', 'ok']);
  const ai = sent.find(s => s.url.startsWith(AI))!;
  assert.equal(ai.url, AI + '/chat/completions');
  assert.equal(ai.body.model, 'gemini-3.5-flash', 'provider prefix stripped');
  for (const field of ['provider', 'plugins', 'usage', 'models', 'web_search_options']) assert.equal(ai.body[field], undefined, field + ' is OpenRouter-only');
  assert.match(String((ai.headers as any).Authorization), /^Bearer AIza/);
  assert.ok(!ai.url.includes('key='), 'key never travels in the URL');
  const row = (await h.db.query("SELECT actual_usd, outcome FROM model_usage WHERE job_id=$1 AND model='aistudio/gemini-3.5-flash' ORDER BY created_at DESC LIMIT 1", [jobId])).rows[0];
  assert.equal(Number(row.actual_usd), 0);
  // The paid-only family is never called under free-only, even though it is pooled and probed.
  assert.ok(!sent.some(s => s.body?.model === 'gemini-3.5-pro'));
  // OpenRouter stays short-circuited for its own candidates while AI Studio keeps serving.
  sent.length = 0;
  const again: any = await request('tier:light');
  assert.equal(again.testingagent.servedBy, 'aistudio/gemini-3.5-flash');
  assert.ok(!sent.some(s => s.body?.model === 'acme/primary:free'));
});

test('without a fresh free-tier attestation (or when disabled) AI Studio is never called; all providers exhausted ⇒ 429', async () => {
  for (const over of [{attestation: undefined}, {attestation: {at: new Date(Date.now() - 3 * 86400_000).toISOString(), freeTier: true, detail: 'old'}}, {billing: 'unknown'}, {enabled: false}, {attestation: {at: new Date().toISOString(), freeTier: false, detail: 'billed'}}]) {
    await setProviders(providers(over));
    script = {'acme/primary:free': openrouterQuota};
    sent.length = 0;
    quotas.openrouter.until = 0;
    await assert.rejects(() => request('acme/primary:free'), (e: any) => e.statusCode === 429 && /quota exhausted/i.test(e.message));
    assert.ok(!sent.some(s => s.url.startsWith(AI)), JSON.stringify(over));
  }
});

test('AI Studio 429s cool down only that model: RetryInfo for per-minute limits, Pacific midnight for per-day quotas', async () => {
  const now = Date.UTC(2026, 10, 21, 12, 0, 0);
  const minute = aistudioCooldown([{error: {code: 429, status: 'RESOURCE_EXHAUSTED', details: [{'@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '37s'}]}}], now);
  assert.equal(minute.until, now + 37_000);
  const day = aistudioCooldown({error: {code: 429, details: [{'@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier'}]}]}}, now);
  assert.equal(day.until, nextPacificMidnight(now));
  assert.equal(new Date(day.until).toISOString(), '2026-11-22T08:00:00.000Z', 'midnight PST is 08:00 UTC');
  script = {'acme/primary:free': () => new Response('{}', {status: 503}), 'gemini-3.5-flash': () => new Response(JSON.stringify([{error: {code: 429, details: [{'@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '12s'}]}}]), {status: 429})};
  await assert.rejects(() => request('acme/primary:free'), (e: any) => e.statusCode === 503);
  const c = cooldowns.get('aistudio/gemini-3.5-flash')!;
  assert.ok(c.until - Date.now() <= 31_000 && c.until - Date.now() > 25_000, 'retryDelay below the 30 s floor is raised to 30 s');
  assert.equal(quotas.aistudio.until, 0, 'AI Studio quotas are per model, not account-wide');
});

test('Gemini thought signatures are kept per job and restored when a client drops them; foreign tool calls get the documented skip marker', async () => {
  const signature = {google: {thought_signature: 'opaque-signature-blob'}};
  script = {'acme/primary:free': () => new Response('{}', {status: 503}), 'gemini-3.5-flash': () => ok('{"value":"READY"}', {extra_content: signature})};
  const first: any = await request('acme/primary:free');
  const call = first.choices[0].message.tool_calls[0];
  // The client (e.g. Pi) drops extra_content when it replays the conversation.
  const replay = [{role: 'user', content: 'probe'}, {role: 'assistant', content: null, tool_calls: [{id: call.id, type: 'function', function: call.function}, {id: 'from-openrouter', type: 'function', function: {name: 'x', arguments: '{}'}}]},
    {role: 'tool', tool_call_id: call.id, content: 'r'}, {role: 'tool', tool_call_id: 'from-openrouter', content: 'r'}];
  sent.length = 0;
  await request('acme/primary:free', {messages: replay});
  const ai = sent.find(s => s.url.startsWith(AI))!;
  const calls = ai.body.messages[1].tool_calls;
  assert.deepEqual(calls[0].extra_content, signature);
  assert.equal(calls[1].extra_content.google.thought_signature, SKIP_SIGNATURE);
  // Another job never receives this job's signatures.
  assert.equal(restoreSignatures('00000000-0000-0000-0000-000000000000', replay).messages[1].tool_calls[0].extra_content.google.thought_signature, SKIP_SIGNATURE);
});

test('free-tier attestation: a paid-only model refused with a free-tier 429 passes; an answer or any other error fails closed', async () => {
  await setProviders(providers({attestation: undefined}));
  const cases: [() => Response, boolean][] = [
    [() => new Response(JSON.stringify([{error: {code: 429, message: 'You exceeded your current quota. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 0, model: gemini-3.5-pro', status: 'RESOURCE_EXHAUSTED'}}]), {status: 429}), true],
    [() => new Response(JSON.stringify({choices: [{message: {content: 'ok'}}]}), {status: 200}), false],
    [() => new Response(JSON.stringify({error: {code: 429, message: 'Resource exhausted. Please try again later.'}}), {status: 429}), false],
    [() => new Response(JSON.stringify({error: {code: 403, message: 'PERMISSION_DENIED'}}), {status: 403}), false],
  ];
  for (const [response, expected] of cases) {
    script = {'gemini-3.5-pro': response};
    const r = await h.admin('POST', '/api/v1/models/providers/aistudio/attest', {});
    assert.equal(r.status, 200);
    assert.equal(r.body.freeTier, expected, r.body.detail);
    const stored = (await h.db.query("SELECT value FROM settings WHERE key='modelProviders'")).rows[0].value.aistudio.attestation;
    assert.equal(stored.freeTier, expected);
  }
  assert.equal((await h.db.query("SELECT count(*)::int AS n FROM model_usage WHERE tier='attestation'")).rows[0].n, 4, 'every attestation call is metered');
  assert.ok(!(await h.db.query("SELECT error FROM model_usage WHERE tier='attestation'")).rows.some(r => /AIza/.test(r.error ?? '')));
});

test('AI Studio probes pin proven capabilities; tier admission needs a complete golden score for new members', async () => {
  script = {'gemini-3.5-flash-lite': () => ok()};
  const probe = await probeModel(h.db, 'aistudio/gemini-3.5-flash-lite');
  assert.equal(probe.pass, true, probe.error);
  const pinned = (await h.db.query("SELECT value FROM settings WHERE key='modelProviders'")).rows[0].value.aistudio.models['gemini-3.5-flash-lite'];
  assert.deepEqual(pinned, {tools: true, toolChoice: true, image: false});
  const paid = await probeModel(h.db, 'aistudio/gemini-3.5-pro');
  assert.equal(paid.pass, false);
  assert.match(paid.error!, /paid-only-model/);
  const tiers = (await h.admin('GET', '/api/v1/models/tiers')).body;
  const paidPooled = await h.admin('PUT', '/api/v1/settings/model-tiers', {tiers: tiers.tiers, cooldownSeconds: 600, probeMaxAgeDays: 14});
  assert.equal(paidPooled.status, 400, 'a paid-only AI Studio model cannot be (re)admitted under free-only');
  assert.match(paidPooled.body.error, /paid-only-model/);
  const light = tiers.tiers.light.filter((m: string) => m !== 'aistudio/gemini-3.5-pro');
  const put = (pool: string[]) => h.admin('PUT', '/api/v1/settings/model-tiers', {tiers: {...tiers.tiers, light, standard: pool}, cooldownSeconds: 600, probeMaxAgeDays: 14, minBenchmarkScore: 0.7});
  const refused = await put(['aistudio/gemini-3.5-flash-lite']);
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /golden benchmark score/);
  await h.db.query("INSERT INTO settings(key,value) VALUES('modelBenchmarks','{}') ON CONFLICT DO NOTHING");
  await h.db.query("UPDATE settings SET value=value||$1::jsonb WHERE key='modelBenchmarks'", [JSON.stringify({'aistudio/gemini-3.5-flash-lite': {complete: true, score: 0.8}})]);
  assert.equal((await put(['aistudio/gemini-3.5-flash-lite'])).status, 200);
  await h.db.query("UPDATE settings SET value=value||$1::jsonb WHERE key='modelBenchmarks'", [JSON.stringify({'aistudio/gemini-3.5-flash-lite': {complete: false, score: null}})]);
  // Already pooled: grandfathered, so re-saving the pools keeps working.
  assert.equal((await put(['aistudio/gemini-3.5-flash-lite'])).status, 200);
});

test('Google API keys are redacted from coordinator text', () => {
  assert.equal(redact('key=AIzaSyA1234567890abcdefghijklmnopqrstuv x'), 'key=[REDACTED-GOOGLE-KEY] x');
  assert.equal(accountQuota, quotas.openrouter);
});

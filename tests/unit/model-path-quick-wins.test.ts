import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {chat, decide, jobModelSession, MODEL_TOKEN_RENEW_MS, modelSession} from '../../packages/worker/src/shared/model.ts';
import {gateway, modelRequest} from '../../apps/coordinator/src/models.ts';
import {coordinatorAgent} from '../../packages/worker/src/runtime.ts';
import {resolveIntent} from '../../packages/worker/src/shared/locator-cache.ts';
import {runAiAction} from '../../packages/worker/src/shared/ai-action.ts';
import {independentReview, reviewerUnavailable} from '../../packages/worker/src/repair/index.ts';
import {subscriptionProbeCapability, withCurrentProbeStatus} from '../../packages/worker/src/capabilities.ts';
import {routableWorker} from '../../packages/contracts/src/worker-routing.ts';

const job = {id: '00000000-0000-4000-8000-000000000001', fence: 1};

test('modelSession uses the paired coordinator origin, not the PUBLIC_URL in the token response', async () => {
  const calls: string[] = [];
  const fakeApi = (async (url: string) => {
    calls.push(url);
    return {token: 'tok-1', baseUrl: 'https://public.invalid/model/v1'};
  }) as any;
  const s = await modelSession(job, {api: fakeApi, server: () => 'http://100.64.0.1:18080'});
  assert.deepEqual(calls, [`/api/v1/jobs/${job.id}/model-token`]);
  assert.equal(s.token, 'tok-1');
  assert.equal(s.baseUrl, 'http://100.64.0.1:18080/model/v1');
  // Compatibility: a worker without a paired server still takes the response field.
  const legacy = await modelSession(job, {api: fakeApi, server: () => undefined});
  assert.equal(legacy.baseUrl, 'https://public.invalid/model/v1');
});

test('gateway: the concurrency limit answers 429 (like /v1/systemone), and the worker reads it as unavailable', async () => {
  const settings: Record<string, any> = {
    budget: {maxParallel: 1, freeOnly: true, maxOutputTokens: 256, limitUsd: 1},
    models: {verification: 'vendor/model:free'},
  };
  const client = {query: async (sql: string) => /COUNT\(\*\)/i.test(sql) ? {rows: [{n: 1}]} : /SUM/.test(sql) ? {rows: [{total: 0}]} : {rows: []}, release: () => {}};
  const pool = {
    connect: async () => client,
    query: async (sql: string, params?: any[]) => /FROM settings/i.test(sql) ? {rows: settings[params?.[0]] ? [{value: settings[params![0]]}] : []}
      // C3 gatewayDataClass: a synthetic (Class 0) job without an environment.
      : /FROM jobs j/i.test(sql) ? {rows: [{data_class: 0, kind: null, declared: null}]} : {rows: []},
  } as any;
  const orig = {catalog: gateway.catalog, key: gateway.key, send: gateway.send};
  let sent = 0;
  gateway.catalog = async () => ({data: [{id: 'vendor/model:free', pricing: {prompt: '0', completion: '0'}, supported_parameters: ['tools', 'tool_choice'], architecture: {input_modalities: ['text']}}]});
  gateway.key = async () => 'sk-test-0000';
  gateway.send = async () => {
    sent++;
    throw Error('must not reach the provider');
  };
  try {
    const e: any = await modelRequest(job.id, {model: 'vendor/model:free', messages: [{role: 'user', content: 'hi'}]}, {pool}).then(() => undefined, err => err);
    assert.ok(e, 'the request must be refused');
    assert.equal(e.message, 'Model concurrency limit reached');
    assert.equal(e.statusCode, 429);
    assert.equal(sent, 0);
  } finally {
    Object.assign(gateway, orig);
  }
  // Worker side: the same answer from the gateway is "temporarily unavailable", never a hard error.
  const r = await chat({token: 't', baseUrl: 'http://gw.invalid/model/v1'}, {model: 'tier:light', messages: []}, {
    fetch: async () => new Response(JSON.stringify({error: 'Model concurrency limit reached'}), {status: 429, headers: {'content-type': 'application/json'}}),
  } as any);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.unavailable, true);
  assert.equal(!r.ok && r.status, 429);
});

test('chat() and decide() go through the worker keep-alive coordinator pool', async () => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(String(req.url));
    res.setHeader('content-type', 'application/json');
    res.end(req.url?.endsWith('/systemone') ? JSON.stringify({answers: {q: {type: 'noul', noul: 0.9}}}) : JSON.stringify({choices: [{message: {content: 'ok'}}]}));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const session = {token: 't', baseUrl: origin + '/model/v1'};
    const c = await chat(session, {model: 'tier:light', messages: []});
    assert.equal(c.ok, true);
    const d = await decide(session, {state: 'x', questions: {q: {type: 'noul'}}});
    assert.equal(d.ok, true);
    assert.deepEqual(seen, ['/model/v1/chat/completions', '/model/v1/systemone']);
    assert.ok(origin in (coordinatorAgent as any).stats, 'the calls were dispatched by coordinatorAgent');
  } finally {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  }
});

test('jobModelSession: one token per job, renewed before expiry, on a 401, and never caching a failed mint', async () => {
  // chat() checks renewal against the real clock, so the fake clock starts at real time.
  const t0 = Date.now();
  let clock = t0, mints = 0;
  const mint = async () => ({token: 'tok-' + ++mints, baseUrl: 'http://gw.invalid/model/v1'});
  const deps = {mint, now: () => clock};
  const j = {id: '00000000-0000-4000-8000-0000000000a1', fence: 7};
  const [a, b] = await Promise.all([jobModelSession(j, deps), jobModelSession(j, deps)]);
  const c = await jobModelSession(j, deps);
  assert.equal(mints, 1, 'concurrent and repeated calls share one token');
  assert.ok(a === b && b === c);
  assert.equal(a.token, 'tok-1');
  assert.equal(a.renewAt, t0 + MODEL_TOKEN_RENEW_MS);
  assert.ok(MODEL_TOKEN_RENEW_MS < 60 * 60_000, 'renewal happens before the one-hour token expiry');
  // Shortly before expiry the same session object is renewed in place.
  clock += MODEL_TOKEN_RENEW_MS;
  assert.equal((await jobModelSession(j, deps)).token, 'tok-2');
  assert.equal(mints, 2);
  // A re-leased job (new fence) gets its own token.
  assert.equal((await jobModelSession({...j, fence: 8}, deps)).token, 'tok-3');

  // A 401 from the gateway renews once and retries with the new token.
  const auths: string[] = [];
  const fetch401 = (async (_url: string, init: any) => {
    auths.push(init.headers.authorization);
    return auths.length === 1 ? new Response(JSON.stringify({error: 'Invalid or expired job token'}), {status: 401}) : new Response(JSON.stringify({choices: [{message: {content: 'ok'}}]}), {status: 200});
  }) as any;
  const s = await jobModelSession({...j, fence: 8}, deps);
  const r = await chat(s, {model: 'tier:light', messages: []}, {fetch: fetch401});
  assert.equal(r.ok, true);
  assert.deepEqual(auths, ['Bearer tok-3', 'Bearer tok-4']);
  // A persistent 401 is returned after one retry, not looped on.
  const always401 = (async () => new Response(JSON.stringify({error: 'Invalid or expired job token'}), {status: 401})) as any;
  const r2 = await chat(s, {model: 'tier:light', messages: []}, {fetch: always401});
  assert.equal(r2.ok, false);
  assert.equal(!r2.ok && r2.status, 401);
  assert.equal(mints, 5);

  // A failed mint is not cached: the next call mints again.
  const k = {id: '00000000-0000-4000-8000-0000000000a2', fence: 1};
  let fail = true;
  const flaky = async () => {
    if (fail) throw Error('coordinator down');
    return {token: 'tok-ok', baseUrl: 'http://gw.invalid/model/v1'};
  };
  await assert.rejects(() => jobModelSession(k, {mint: flaky, now: () => clock}), /coordinator down/);
  fail = false;
  assert.equal((await jobModelSession(k, {mint: flaky, now: () => clock})).token, 'tok-ok');
});

test('locator resolution reuses the job model session instead of minting a token per resolution', async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({choices: [{message: {tool_calls: [{function: {name: 'select_target', arguments: JSON.stringify({
      selectedIndex: 1, reasoning: 'matches', confidence: 0.9, causalWeights: {text: 0.5, role: 0.1, label: 0.1, identifier: 0.1, position: 0.1, neighborhood: 0.1}, alternativeIndices: []})}}]}}]}));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    let mints = 0;
    const j = {id: '00000000-0000-4000-8000-0000000000b1', fence: 1};
    const baseUrl = `http://127.0.0.1:${(server.address() as any).port}/model/v1`;
    await jobModelSession(j, {mint: async () => ({token: 'tok-' + ++mints, baseUrl})});
    const candidates = [{index: 0, text: 'Home', role: 'button', label: '', identifier: '', rect: [0, 0, 10, 10], enabled: true}, {index: 1, text: 'Cart', role: 'button', label: '', identifier: '', rect: [0, 20, 10, 10], enabled: true}] as any;
    const client = {lookup: async () => null, record: async () => undefined} as any;
    for (let i = 0; i < 3; i++) {
      const r = await resolveIntent({client, intent: 'tap "Cart"', observe: async () => ({candidates, viewport: {width: 100, height: 100}, route: '/'}), settle: async () => undefined,
        settleTimeoutMs: 1, job: j, mode: 'model-only'});
      assert.equal(r.source, 'model');
      assert.equal(r.index, 1);
    }
    assert.equal(mints, 1, 'three resolutions, one token');
  } finally {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  }
});

test('aiAction reuses the job model session across its steps', async () => {
  let calls = 0;
  const server = http.createServer((_req, res) => {
    calls++;
    const args = calls === 1 ? {reasoning: 'open cart', done: false, action: {kind: 'tap', index: 1}} : {reasoning: 'there', done: true, action: {kind: 'none'}};
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({choices: [{message: {tool_calls: [{function: {name: 'next_action', arguments: JSON.stringify(args)}}]}}]}));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    let mints = 0;
    const j = {id: '00000000-0000-4000-8000-0000000000c1', fence: 1};
    const baseUrl = `http://127.0.0.1:${(server.address() as any).port}/model/v1`;
    await jobModelSession(j, {mint: async () => ({token: 'tok-' + ++mints, baseUrl})});
    const candidates = [{index: 0, text: 'Home', role: 'button', label: '', identifier: '', rect: [0, 0, 10, 10], enabled: true}, {index: 1, text: 'Cart', role: 'button', label: '', identifier: '', rect: [0, 20, 10, 10], enabled: true}] as any;
    const acts: unknown[] = [];
    const r = await runAiAction({goal: 'open the cart', maxSteps: 4, job: j, client: {surface: 'web', flowKey: 'f', branch: 'main', record: async () => undefined} as any,
      observe: async () => ({candidates, viewport: {width: 100, height: 100}, route: '/'}), act: async a => void acts.push(a), settle: async () => undefined});
    assert.equal(r.modelCalls, 2);
    assert.equal(r.goalClaimedDone, true);
    assert.equal(acts.length, 1);
    assert.equal(calls, 2);
    assert.equal(mints, 1, 'two steps, one token');
  } finally {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  }
});

test('repair: an unprobed subscription reviewer blocks before the Pi run; the review call gets the abort signal', async () => {
  // Pure precheck: only a subscription model that is not admitted is refused; gateway models are never prechecked here.
  const c0 = {dataClass: 0 as const, class1Subscription: []}, c1 = {dataClass: 1 as const, class1Subscription: []};
  assert.match(String(reviewerUnavailable('claude:claude-sonnet-5-5', c0, () => false)?.reason), /claude:claude-sonnet-5-5 has no passing live probe in the last 14 days.*repair not attempted/);
  assert.equal(reviewerUnavailable('claude:claude-sonnet-5-5', c0, () => false)?.code, undefined, 'a missing probe is not a policy refusal');
  assert.equal(reviewerUnavailable('claude:claude-sonnet-5-5', c0, () => true), undefined);
  assert.equal(reviewerUnavailable('codex:gpt-6-luna', c0), undefined, 'Codex is owner-approved without a probe');
  assert.equal(reviewerUnavailable('openrouter/some-model:free', c1, () => false), undefined);
  assert.equal(reviewerUnavailable(undefined, c1, () => false), undefined);
  // C3: a Class 1 job refuses a subscription reviewer before the probe is even considered (policy refusal, with its code).
  const refused = reviewerUnavailable('codex:gpt-6-luna', c1, () => true);
  assert.equal(refused?.code, 'class1-subscription-cli-refused');
  assert.match(String(refused?.reason), /refused for this job.*repair not attempted/);
  assert.equal(reviewerUnavailable('claude:claude-sonnet-5-5', c1, () => false)?.code, 'class1-subscription-not-approved', 'Class 1 is checked before the probe');
  const approved = {dataClass: 1 as const, class1Subscription: ['claude:claude-sonnet-5-5']};
  assert.match(String(reviewerUnavailable('claude:claude-sonnet-5-5', approved, () => false)?.reason), /no passing live probe/);
  assert.equal(reviewerUnavailable('claude:claude-sonnet-5-5', approved, () => true), undefined);
  // Ordering: the precheck returns `blocked` before runPi is ever called.
  const src = fs.readFileSync(path.join(import.meta.dirname, '../../packages/worker/src/repair/index.ts'), 'utf8');
  const body = src.slice(src.indexOf('export async function repair('));
  const pre = body.indexOf('reviewerUnavailable(roles.verification, access)'), pi = body.indexOf('await runPi(');
  assert.ok(pre > 0 && pi > 0 && pre < pi, 'reviewer precheck precedes the Pi run');
  assert.match(body.slice(pre, pi), /status: 'blocked'/);

  // The subscription review receives the job's abort signal.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-review-'));
  try {
    const controller = new AbortController();
    let got: AbortSignal | undefined, gotAccess: unknown;
    const verdict = await independentReview(dir, [], 'tok', 'codex:gpt-6-luna', 'req', 'patch', 'ok', c0, controller.signal, {
      codexReview: (async (_m: string, _s: string, _u: string, access: unknown, signal?: AbortSignal) => {
        got = signal;
        gotAccess = access;
        return {model: 'codex:gpt-6-luna', ms: 1, tokens: 0, value: {accept: true, reason: 'fine'}};
      }) as any,
    });
    assert.equal(got, controller.signal);
    assert.equal(gotAccess, c0, 'the C3 access still reaches the review');
    assert.deepEqual(verdict, {accept: true, reason: 'fine'});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('capabilities report subscription probe status (model, pass, expiresAt only); fleet routing ignores it', () => {
  const probes: any = {
    'claude:claude-sonnet-5-5': {model: 'claude:claude-sonnet-5-5', at: '2026-11-20T10:00:00.000Z', pass: true, auth: '/home/x/.claude/.credentials.json', ms: 900},
    'codex:gpt-6-luna': {model: 'codex:gpt-6-luna', at: '2026-11-01T00:00:00.000Z', pass: false, error: 'sign-in expired token=abc'},
    'not-a-subscription': {model: 'x', at: '2026-11-20T10:00:00.000Z', pass: true},
  };
  const cap = subscriptionProbeCapability(probes);
  assert.deepEqual(cap, {subscriptionProbes: [
    {model: 'claude:claude-sonnet-5-5', pass: true, expiresAt: '2026-12-04T10:00:00.000Z'},
    {model: 'codex:gpt-6-luna', pass: false, expiresAt: null},
  ]});
  assert.doesNotMatch(JSON.stringify(cap), /credentials|token|auth|error/);
  assert.deepEqual(subscriptionProbeCapability({}), {}, 'no probe records: no field');
  // The heartbeat re-reads the probes instead of sending the startup snapshot.
  const startup = {engines: ['repair'], subscriptionProbes: [{model: 'claude:old', pass: true, expiresAt: null}]};
  assert.deepEqual(withCurrentProbeStatus(startup, {}), {engines: ['repair']});
  assert.deepEqual(withCurrentProbeStatus(startup, probes).subscriptionProbes, cap.subscriptionProbes);
  // Routing reads only its own fields.
  const base = {engines: ['repair', 'web'], platform: 'linux', site: 'contabo', workspaces: ['qa'], devicePlatforms: [], tools: ['modelGateway']};
  assert.deepEqual(routableWorker('w1', {...base, ...cap}), routableWorker('w1', base));
});

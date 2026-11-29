import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import {chat, decide, modelSession} from '../../packages/worker/src/shared/model.ts';
import {gateway, modelRequest} from '../../apps/coordinator/src/models.ts';
import {coordinatorAgent} from '../../packages/worker/src/runtime.ts';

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
    query: async (sql: string, params?: any[]) => /FROM settings/i.test(sql) ? {rows: settings[params?.[0]] ? [{value: settings[params![0]]}] : []} : {rows: []},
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

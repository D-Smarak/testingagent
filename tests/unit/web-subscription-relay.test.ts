import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {startSubscriptionRelay} from '../../packages/worker/src/engines/web/subscription-relay.ts';
import {gatewayExplorerModel, subscriptionExplorerModel} from '../../packages/worker/src/engines/web/index.ts';

const access = {dataClass: 0 as const, class1Subscription: []};
const request = {
  tools: [{function: {name: 'choose_action', parameters: {properties: {actionId: {enum: ['a:Gift cards:1', 'textbox:Email:10000']}}}}}],
  messages: [{role: 'system', content: 'SYSTEM_RULES'}, {role: 'user', content: 'PAGE_TEXT'}],
};
const ask = (relay: {gatewayUrl: string; token: string}, body: unknown = request, token = relay.token) =>
  fetch(relay.gatewayUrl + '/chat/completions', {method: 'POST', headers: {authorization: 'Bearer ' + token}, body: JSON.stringify(body)});

test('the relay turns one explorer request into one structured CLI answer', async () => {
  const calls: any[] = [];
  const answers = [{actionId: 'a:Gift cards:1', reason: 'unvisited', text: null}, {actionId: 'textbox:Email:10000', reason: 'form', text: 'x@example.com'}];
  const relay = await startSubscriptionRelay({model: 'codex:gpt-6-luna', access, structured: async (...args) => {
    const index = calls.push(args) - 1;
    await delay(20);
    return {value: answers[index]!};
  }});
  try {
    const parsed = async () => JSON.parse((await (await ask(relay)).json() as any).choices[0].message.tool_calls[0].function.arguments);
    assert.deepEqual(relay.stats.answerMs, []);
    assert.deepEqual(await parsed(), {actionId: 'a:Gift cards:1', reason: 'unvisited'});
    assert.equal(relay.stats.answerMs.length, 1);
    const [firstMs] = relay.stats.answerMs;
    assert.deepEqual(await parsed(), answers[1]);
    const [model, prompt, schema, opts] = calls[0];
    assert.equal(model, 'codex:gpt-6-luna');
    assert.ok(prompt.includes('SYSTEM_RULES') && prompt.includes('PAGE_TEXT'));
    assert.deepEqual(schema.properties.actionId.enum, ['a:Gift cards:1', 'textbox:Email:10000']);
    assert.deepEqual(schema.required, Object.keys(schema.properties), 'strict structured output needs every key required');
    assert.equal(opts.access, access);
    const {answerMs, ...stats} = relay.stats;
    assert.deepEqual(stats, {model: 'codex:gpt-6-luna', answered: 2, failed: 0, stopped: false});
    assert.equal(answerMs.length, stats.answered);
    assert.equal(answerMs[0], firstMs);
    for (const ms of answerMs) assert.ok(Number.isInteger(ms) && ms >= 10, `Expected at least 10 whole milliseconds, got ${ms}`);
  } finally {
    await relay.close();
  }
  await assert.rejects(ask(relay), 'closed with the job');
});

test('the relay refuses other callers and other requests without starting the CLI', async () => {
  let calls = 0;
  const relay = await startSubscriptionRelay({model: 'codex:gpt-6-luna', access, structured: async () => (calls++, {value: {}})});
  try {
    assert.equal((await ask(relay, request, 'wrong')).status, 401);
    assert.equal((await ask(relay, request, 'f'.repeat(64))).status, 401);
    assert.equal((await ask(relay, {messages: [{role: 'user', content: 'free chat'}]})).status, 400);
    assert.equal((await fetch(relay.gatewayUrl + '/other', {headers: {authorization: 'Bearer ' + relay.token}})).status, 404);
    assert.equal(calls, 0);
  } finally {
    await relay.close();
  }
});

test('a CLI that keeps failing is stopped after two calls and its reason is kept', async () => {
  let calls = 0;
  const relay = await startSubscriptionRelay({model: 'codex:gpt-6-luna', access, structured: async () => { calls++; throw Error('usage limit reached'); }});
  try {
    for (let i = 0; i < 4; i++) assert.equal((await ask(relay)).status, 503);
    assert.equal(calls, 2);
    assert.deepEqual(relay.stats, {model: 'codex:gpt-6-luna', answered: 0, answerMs: [], failed: 2, stopped: true, lastError: 'usage limit reached'});
  } finally {
    await relay.close();
  }
});

test('the web explorer uses an allowed subscription role and otherwise the gateway model', () => {
  const job = (explorer: string, kind = 'local', class1Subscription: string[] = []) => ({modelRoles: {explorer, escalation: 'vendor/free'}, environment: {kind}, modelAccess: {class1Subscription}});
  assert.equal(subscriptionExplorerModel(job('codex:gpt-6-luna')), 'codex:gpt-6-luna');
  assert.equal(subscriptionExplorerModel(job('vendor/other')), undefined);
  assert.equal(subscriptionExplorerModel(job('claude:claude-haiku-5-5'), () => false), undefined, 'no passing probe');
  // Live (Class 1) data: only an owner-approved id.
  assert.equal(subscriptionExplorerModel(job('codex:gpt-6-luna', 'staging')), undefined);
  assert.equal(subscriptionExplorerModel(job('codex:gpt-6-luna', 'staging', ['codex:gpt-6-luna'])), 'codex:gpt-6-luna');
  assert.equal(gatewayExplorerModel(job('codex:gpt-6-luna').modelRoles), 'vendor/free');
});

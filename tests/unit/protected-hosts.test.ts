import test from 'node:test';
import assert from 'node:assert/strict';
import {matchHostRule, projectV2Schema} from '../../packages/contracts/src/index.ts';
import {allowedOrigins, egressArgs, isSelfBlockedMessage} from '../../packages/worker/src/engines/web/egress.ts';
import {decideJob, protectedHostHit} from '../../apps/coordinator/src/services/policy.ts';

const project = (over: any = {}, target: any = {}) => ({
  schemaVersion: 2, name: 'shop',
  environments: [{name: 'local', kind: 'local', origin: 'http://127.0.0.1:18480', forbiddenExternalHosts: ['example.com', '127.0.0.1:8000'], ...over}],
  targets: [{kind: 'web', id: 'web', environment: 'local', ...target}],
});

test('host rules match subdomains, one port, and every loopback name', () => {
  const rules = ['example.com', '127.0.0.1:8000'];
  for (const u of ['https://example.com', 'http://api.Example.com:81/x', 'https://example.com./', 'http://localhost:8000', 'http://0.0.0.0:8000', 'http://[::1]:8000', 'http://[::]:8000', 'http://[::ffff:127.0.0.1]:8000', 'http://[::ffff:0.0.0.0]:8000', 'ws://127.0.0.1:8000/ws'])
    assert.ok(matchHostRule(u, rules), u);
  for (const u of ['https://notexample.com', 'https://example.com.evil.test', 'http://127.0.0.1:18480', 'http://localhost:80', 'http://[::ffff:10.0.0.1]:8000', 'data:text/plain,x'])
    assert.equal(matchHostRule(u, rules), undefined, u);
  assert.equal(matchHostRule('https://a.test', ['a.test:443']), 'a.test:443', 'default ports count');
});

test('a manifest may not target or allow a host it forbids', () => {
  assert.ok(projectV2Schema.safeParse(project({}, {firstPartyOrigins: ['http://127.0.0.1:18481']})).success);
  const bad = (p: any, re: RegExp) => assert.match(JSON.stringify(projectV2Schema.safeParse(p).error?.issues), re);
  bad(project({origin: 'http://localhost:8000'}), /forbidden hosts/);
  bad(project({kind: 'staging', origin: 'https://api.example.com'}), /forbidden hosts/);
  bad(project({}, {explorer: {allowedThirdPartyOrigins: ['https://cdn.example.com']}}), /is a forbidden host/);
  bad(project({}, {firstPartyOrigins: ['http://127.0.0.1:8000']}), /is a forbidden host/);
  bad(project({}, {firstPartyOrigins: ['https://api.other.test']}), /must be loopback/);
});

test('install-wide protected hosts refuse a job whatever the project declares', async () => {
  const hosts = ['example.com', '127.0.0.1:8000'];
  assert.equal(protectedHostHit(project(), hosts), undefined);
  assert.equal(protectedHostHit({baseUrl: 'http://localhost:8000/x'}, hosts)?.rule, '127.0.0.1:8000', 'Phase 1 projects too');
  assert.equal(protectedHostHit(project({}, {explorer: {allowedThirdPartyOrigins: ['https://api.example.com']}}), hosts)?.rule, 'example.com');
  assert.equal(protectedHostHit(project({fixtures: {mailbox: {mailpit: 'http://127.0.0.1:8000'}}}), hosts)?.rule, '127.0.0.1:8000');
  for (const t of [{pages: {firstPartyOrigins: ['http://localhost:8000']}}, {health: ['http://127.0.0.1:8000/ready']}]) assert.equal(protectedHostHit(project({}, t), hosts)?.rule, '127.0.0.1:8000');
  const q: any = {query: async (_sql: string, [key]: string[]) => ({rows: key === 'protectedHosts' ? [{value: {hosts}}] : []})};
  const decide = (origin: string, kind: any = 'local') => decideJob(q, {id: null, name: 'e', kind, safety: {} as any, config: {origin}, dataClass: 0}, 'web', {config: project()}, {});
  assert.deepEqual([(await decide('https://www.example.com', 'staging') as any).code, (await decide('http://127.0.0.1:8000') as any).code], ['protected-host', 'protected-host']);
  assert.equal((await decide('http://127.0.0.1:18480')).allowed, true);
});

test('browser egress: forbidden wins over allowed, and loopback targets resolve only their exact ports', () => {
  const target = {firstPartyOrigins: ['http://127.0.0.1:18481/'], explorer: {allowedThirdPartyOrigins: ['http://127.0.0.1:8000', 'https://fonts.test']}};
  assert.deepEqual(allowedOrigins(target, ['127.0.0.1:8000']), ['http://127.0.0.1:18481', 'https://fonts.test']);
  assert.deepEqual(egressArgs('http://127.0.0.1:18480', ['https://fonts.test']),
    ['--host-resolver-rules=MAP 127.0.0.1:18480 127.0.0.1:18480, MAP fonts.test:443 fonts.test:443, MAP * ~NOTFOUND']);
  assert.deepEqual(egressArgs('https://staging.test', []), [], 'remote targets keep their previous behaviour');
});

test("only the browser's message about a URL this run blocked is ignored", () => {
  const blocked = new Set(['https://img.test/a.png', 'wss://live.test/ws']);
  const at = (text: string, url = '') => isSelfBlockedMessage(text, url, blocked);
  assert.ok(at('Failed to load resource: net::ERR_BLOCKED_BY_CLIENT.Inspector', 'https://img.test/a.png'));
  assert.ok(at('Failed to load resource: net::ERR_NAME_NOT_RESOLVED', 'https://img.test/a.png'));
  assert.ok(at("WebSocket connection to 'wss://live.test/ws' failed: Error in connection establishment: net::ERR_NAME_NOT_RESOLVED"));
  assert.ok(!at('Failed to load resource: net::ERR_BLOCKED_BY_CLIENT', 'https://other.test/a.png'), 'a URL this run did not block');
  assert.ok(!at('Failed to load resource: net::ERR_CONNECTION_REFUSED', 'https://img.test/a.png'), 'another network error');
  assert.ok(!at('Image failed: net::ERR_BLOCKED_BY_CLIENT', 'https://img.test/a.png'), 'logged by the page itself');
});

test('scripts of an environment stay below targets/', () => {
  const ok = (script: string) => projectV2Schema.safeParse(project({fixtures: {control: {script}}})).success;
  assert.deepEqual([ok('targets/shop/control.py'), ok('targets/../../control.py')], [true, false]);
});

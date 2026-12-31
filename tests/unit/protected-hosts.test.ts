import test from 'node:test';
import assert from 'node:assert/strict';
import {matchHostRule, projectV2Schema} from '../../packages/contracts/src/index.ts';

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

test('scripts of an environment stay below targets/', () => {
  const ok = (script: string) => projectV2Schema.safeParse(project({fixtures: {control: {script}}})).success;
  assert.deepEqual([ok('targets/shop/control.py'), ok('targets/../../control.py')], [true, false]);
});

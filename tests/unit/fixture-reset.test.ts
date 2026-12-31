import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type {AddressInfo} from 'node:net';
import {fixtureLeases} from '../../packages/contracts/src/index.ts';
import {root, state} from '../../packages/worker/src/runtime.ts';
import {prepareTestType} from '../../packages/worker/src/shared/fixture-reset.ts';

test('a test type starts from the reset fixture; other jobs, code checks and other environments do not reset', async () => {
  const calls: string[] = [];
  let status = 200;
  const server = http.createServer((req, res) => { calls.push(`${req.method} ${req.url}`); res.writeHead(status).end('{}'); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const job = (more: object = {}, kind = 'local', fixtures: object | undefined = {resetHttp: {method: 'POST', path: '/__reset'}}) =>
      ({id: 'j', engine: 'api-race', test_type: 'concurrency', environment: {kind, safety: {allowMutatingHttp: true}, config: {origin, fixtures}}, ...more});
    assert.equal(await prepareTestType(job()), undefined);
    assert.deepEqual(calls, ['POST /__reset']);
    await prepareTestType(job({test_type: null}));
    await prepareTestType(job({engine: 'static-analysis'}));
    assert.equal(await prepareTestType(job({}, 'local', {})), undefined);
    assert.match((await prepareTestType(job({}, 'staging')))!, /only allowed in local/);
    assert.equal(calls.length, 1);
    status = 500;
    assert.match((await prepareTestType(job()))!, /not run: Fixture reset answered HTTP 500/);
  } finally { server.close(); }
});

const restoring = {name: 'web', kind: 'local', config: {fixtures: {restore: {script: 'targets/x/state.py', snapshot: 'fresh', beforeTestTypes: true}}}};

test('leases: a test type has the restored app alone, other jobs on it share it, and it is opt-in on local environments', () => {
  const api = {...restoring, name: 'api'}, other = {...restoring, name: 'other', config: {fixtures: {restore: {...restoring.config.fixtures.restore, script: 'targets/x/else.py'}}}};
  const all = [restoring, api, other];
  const both = (mode: string) => [{name: 'fixture:app:web', mode}, {name: 'fixture:app:api', mode}];
  assert.deepEqual(fixtureLeases('app', 'web', 'smoke', restoring, all), both('exclusive'));
  assert.deepEqual(fixtureLeases('app', 'web', null, restoring, all), both('shared'));
  assert.deepEqual(fixtureLeases('app', 'repro-gate', null, restoring, all), both('shared'));
  assert.deepEqual(fixtureLeases('app', 'static-analysis', 'static-analysis', restoring, all), []);
  assert.deepEqual(fixtureLeases('app', 'ux-review', 'usability', restoring, all), []);
  assert.deepEqual(fixtureLeases('app', 'web', 'smoke', {...restoring, kind: 'staging'}, all), []);
  const {beforeTestTypes: _, ...plain} = restoring.config.fixtures.restore;
  assert.deepEqual(fixtureLeases('app', 'web', 'smoke', {...restoring, config: {fixtures: {restore: plain}}}, all), []);
});

test('a test type runs the restore script and forgets saved sign-ins; without the lease or after a failure it does not start', async () => {
  const project_id = 'unit-' + crypto.randomUUID(), auth = path.join(state, 'secure/auth', project_id);
  const calls: string[][] = [];
  let code = 0;
  const exec = (async (command: string, args: string[]) => { calls.push([command, ...args]); return {code, stdout: '', stderr: 'no saved state'}; }) as any;
  const job = (more: object = {}) => ({engine: 'web', test_type: 'smoke', project_id, environment: restoring,
    input: {resourceLeases: [{name: 'fixture:app:web', mode: 'exclusive'}]}, ...more});
  await fs.mkdir(auth, {recursive: true});
  try {
    assert.equal(await prepareTestType(job(), undefined, exec), undefined);
    assert.deepEqual(calls, [['python3', '-B', path.join(root, 'targets/x/state.py'), 'restore', 'fresh']]);
    await assert.rejects(fs.stat(auth), /ENOENT/);
    assert.match((await prepareTestType(job({input: {}}), undefined, exec))!, /not run: the job does not hold the fixture lease/);
    await prepareTestType(job({test_type: null}), undefined, exec);
    assert.equal(calls.length, 1);
    code = 1;
    assert.match((await prepareTestType(job(), undefined, exec))!, /not run: Fixture restore failed: no saved state/);
  } finally { await fs.rm(auth, {recursive: true, force: true}); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {fixtureLeases} from '../../packages/contracts/src/index.ts';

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

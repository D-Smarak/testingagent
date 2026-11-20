import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './harness.ts';
import {baoSealed} from '../../apps/coordinator/src/secrets/bao.ts';

let h: Awaited<ReturnType<typeof setup>>;
before(async () => (h = await setup()));
after(() => h.teardown());

test('metrics report the live OpenBao seal state; an unreachable OpenBao is unknown, not unsealed', async () => {
  const r = await h.app.inject({method: 'GET', url: '/metrics'});
  assert.equal(r.statusCode, 200);
  const live = await baoSealed();
  assert.notEqual(live, null, 'local OpenBao must be reachable for this check');
  assert.match(r.body, new RegExp(`testingagent_bao_sealed ${live ? 1 : 0}`));
  assert.equal(await baoSealed('http://127.0.0.1:9'), null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {modelSession} from '../../packages/worker/src/shared/model.ts';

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

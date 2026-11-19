import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {renewAppToken} from '../../apps/coordinator/src/secrets/bao.ts';
import {assertJobPolicy} from '../../packages/worker/src/android/policy.ts';

async function fakeBao(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return {url: `http://127.0.0.1:${(server.address() as any).port}`, close: () => new Promise(r => server.close(r))};
}

test('periodic app token is renewed and its TTL recorded without exposing the token', async () => {
  const seen: string[] = [];
  const bao = await fakeBao((req, res) => {
    seen.push(req.url!);
    res.setHeader('content-type', 'application/json');
    if (req.url!.endsWith('lookup-self')) res.end(JSON.stringify({data: {period: 604800, ttl: 1000, renewable: true}}));
    else res.end(JSON.stringify({auth: {lease_duration: 604800}}));
  });
  try {
    const status = await renewAppToken(bao.url, 'fake-token');
    assert.deepEqual(seen, ['/v1/auth/token/lookup-self', '/v1/auth/token/renew-self']);
    assert.equal(status.periodic, true);
    assert.equal(status.ttlSeconds, 604800);
    assert.equal(status.lastError, null);
    assert.ok(!JSON.stringify(status).includes('fake-token'));
  } finally {
    await bao.close();
  }
});

test('renewal failure is reported, not thrown', async () => {
  const bao = await fakeBao((_req, res) => ((res.statusCode = 503), res.end('{}')));
  try {
    const status = await renewAppToken(bao.url, 'fake-token');
    assert.match(status.lastError!, /503/);
  } finally {
    await bao.close();
  }
});

test('worker refuses a forged lease payload that the production envelope forbids', () => {
  const forged = (env: any, engine: string, input: any = {}) => ({engine, input, environment: env, execution: {productionEnabled: false}});
  assert.throws(() => assertJobPolicy(forged({kind: 'production', safety: {}}, 'web')), /Production execution is disabled/);
  assert.throws(() => assertJobPolicy({...forged({kind: 'production', safety: {allowFuzz: true}}, 'api-fuzz'), execution: {productionEnabled: true}}), /not permitted/);
  assert.throws(() => assertJobPolicy(forged({kind: 'local', safety: {}}, 'api-fuzz')), /not permitted/);
  assert.doesNotThrow(() => assertJobPolicy(forged({kind: 'local', safety: {}}, 'web')));
  assert.doesNotThrow(() => assertJobPolicy({engine: 'playwright', input: {}})); // Phase 1 payload without environment
});

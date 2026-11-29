// W10 X1.2 held-out server plants (branch fleet/contabo/W10-X1-heldout only; merged after scoring).
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore fixture is plain JS
import {start, ACCOUNTS} from '../../fixtures/ta-bench-social/server.mjs';

let fx: any;
const call = async (method: string, p: string, body?: unknown, token?: string, headers: Record<string, string> = {}) => {
  const r = await fetch(`http://127.0.0.1:${fx.port}${p}`, {
    method, headers: {'content-type': 'application/json', ...(token ? {authorization: `Bearer ${token}`} : {}), ...headers},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {status: r.status, body: await r.json()};
};
const signIn = async (handle: string) => {
  const a = ACCOUNTS.find((x: any) => x.handle === handle);
  return (await call('POST', '/api/auth/sign-in', {email: a.email, password: a.password})).body.token as string;
};
before(async () => (fx = await start({orderDelayMs: 0, frozenClock: true, plants: 'clean'})));
after(() => fx.close());

const likeCountInFeed = async (token: string) => (await call('GET', '/api/feed', undefined, token)).body.items.find((p: any) => p.id === 'p-05').likeCount;

test('feed cache plant hides other users\' likes after refresh; clean shows them', async () => {
  for (const [plants, expected] of [['clean', 1], [['TBM-H02'], 0]] as const) {
    await call('POST', '/__reset', {plants});
    const a = await signIn('userA');
    const c = await signIn('creator');
    assert.equal(await likeCountInFeed(a), 0);
    await call('POST', '/api/posts/p-05/like', undefined, c);
    assert.equal(await likeCountInFeed(a), expected);
    assert.equal((await call('GET', '/api/posts/p-05', undefined, a)).body.likeCount, 1);
  }
});

test('vendor orders role gate plant', async () => {
  for (const [plants, expected] of [['clean', 403], [['TBM-H08'], 200]] as const) {
    await call('POST', '/__reset', {plants});
    assert.equal((await call('GET', '/api/vendor/orders', undefined, await signIn('userA'))).status, expected);
  }
});

test('two buyers, one item: clean refuses the second; plant lets stock go negative', async () => {
  for (const [plants, second, stock] of [['clean', 409, 0], [['TBM-H10'], 201, -1]] as const) {
    await call('POST', '/__reset', {plants});
    const a = await signIn('userA');
    const b = await signIn('userB');
    await call('POST', '/api/cart/items', {productId: 5, qty: 1}, a);
    await call('POST', '/api/cart/items', {productId: 5, qty: 1}, b);
    const o = {address: 'Lakeside, Pokhara', phone: '9800000001', items: [{productId: 5, qty: 1}]};
    assert.equal((await call('POST', '/api/orders', {...o, name: 'Asha'}, a, {'idempotency-key': 'a'})).status, 201);
    assert.equal((await call('POST', '/api/orders', {...o, name: 'Bikash'}, b, {'idempotency-key': 'b'})).status, second);
    assert.equal((await call('GET', '/api/products/5', undefined, a)).body.stock, stock);
  }
});

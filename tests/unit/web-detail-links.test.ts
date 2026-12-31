import test from 'node:test';
import assert from 'node:assert/strict';
import {matchDetailLinks} from '../../packages/worker/src/engines/web/detail-links.ts';
import {webTargetSchema} from '../../packages/contracts/src/project.ts';

const app = {origin: 'http://127.0.0.1:1', basePath: '/'};
const links = (hrefs: string[], pattern: string, limit = 5, a = app) => matchDetailLinks(hrefs, {from: '/', pattern, limit}, a);

test('only links of this app that match the whole pattern count, each address once', () => {
  const hrefs = ['http://127.0.0.1:1/orders', 'http://127.0.0.1:1/orders/7?tab=pay', 'http://127.0.0.1:1/orders/7#top', 'http://127.0.0.1:1/orders/7/refund',
    'http://127.0.0.1:2/orders/8', 'https://example.com/orders/9', 'mailto:a@example.com', 'not an address', 'http://127.0.0.1:1/orders/10'];
  assert.deepEqual(links(hrefs, '/orders/:id'), ['/orders/7', '/orders/10']);
  assert.deepEqual(links(hrefs, '/orders/:id', 1), ['/orders/7']);
  assert.deepEqual(links(hrefs, '/orders/:id/refund'), ['/orders/7/refund']);
});

test('fixed parts are literal and the base path is removed', () => {
  assert.deepEqual(links(['http://127.0.0.1:1/aXb/1'], '/a.b/:id'), []);
  const based = {origin: app.origin, basePath: '/shop/'};
  assert.deepEqual(links(['http://127.0.0.1:1/shop/orders/1', 'http://127.0.0.1:1/orders/2', 'http://127.0.0.1:1/shopping/orders/3'], '/orders/:id', 5, based), ['/orders/1']);
});

test('the manifest refuses a detail address without an id part', () => {
  const target = (pattern: string) => webTargetSchema.safeParse({kind: 'web', id: 'w', environment: 'local', detailRoutes: [{from: '/orders', pattern}]});
  assert.equal(target('/orders/:id').success, true);
  assert.equal(target('/orders').success, false);
});

test('a fixed page that fits the pattern is not taken for a record', () => {
  const hrefs = ['http://127.0.0.1:1/shops/risk', 'http://127.0.0.1:1/shops/risk/', 'http://127.0.0.1:1/shops/9'];
  assert.deepEqual(matchDetailLinks(hrefs, {from: '/shops', pattern: '/shops/:id', limit: 1, except: ['/shops/risk']}, app), ['/shops/9']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {listItems, refusalVerdict} from '../../packages/worker/src/engines/api/authz.ts';
import {loginRequest} from '../../packages/worker/src/engines/api/auth.ts';
import {matches, placeholderPath} from '../../packages/worker/src/engines/api/openapi.ts';
import {tsHttpCallsites} from '../../packages/worker/src/engines/api/repos.ts';
import {authRecipeSchema} from '../../packages/contracts/src/index.ts';

test('a role is only counted as refused when the answer proves it', () => {
  const read = {write: false, placeholder: false}, write = {write: true, placeholder: false};
  for (const status of [200, 204]) assert.equal(refusalVerdict(status, read), 'failed');
  for (const status of [401, 403]) assert.equal(refusalVerdict(status, write), 'passed');
  // Validation or a missing placeholder object answered first: the access check was never seen.
  for (const status of [400, 404, 409, 422]) assert.equal(refusalVerdict(status, write), 'blocked');
  assert.equal(refusalVerdict(404, {write: false, placeholder: true}), 'blocked');
  assert.equal(refusalVerdict(422, read), 'blocked');
  assert.equal(refusalVerdict(404, read), 'passed');
  for (const status of [0, 429, 500]) assert.equal(refusalVerdict(status, read), 'blocked');
});

test('placeholder paths are well formed for the declared parameter types', () => {
  const spec = {components: {schemas: {Kind: {enum: ['INVOICE', 'RECEIPT']}}}, paths: {'/a/{id}/b/{n}/{kind}/{slug}': {
    parameters: [{in: 'path', name: 'id', schema: {type: 'string', format: 'uuid'}}],
    get: {parameters: [{in: 'path', name: 'n', schema: {type: 'integer'}}, {in: 'path', name: 'kind', schema: {$ref: '#/components/schemas/Kind'}}]}}}};
  assert.equal(placeholderPath(spec, 'GET', '/a/{id}/b/{n}/{kind}/{slug}'), '/a/00000000-0000-4000-8000-000000000000/b/999999999/INVOICE/ta-no-such-object');
});

test('listings are read in the common envelopes', () => {
  for (const json of [[1], {results: [1]}, {data: [1]}, {items: [1]}, {data: {items: [1]}}]) assert.deepEqual(listItems(json), [1]);
  for (const json of [undefined, null, {data: {}}, 'x']) assert.deepEqual(listItems(json), []);
});

test('a role can sign in at its own address', async () => {
  const recipe = authRecipeSchema.parse({kind: 'bearer-json', loginPath: '/login', roleLoginPaths: {admin: '/staff/login'}, body: {email: '{{email}}'}});
  const paths: string[] = [];
  const client: any = {request: async (_m: string, p: string) => paths.push(p)};
  for (const role of ['userA', 'admin', undefined]) await loginRequest(client, recipe, {email: 'a@example.com'}, role);
  assert.deepEqual(paths, ['/login', '/staff/login', '/login']);
});

test('client calls behind a base address are found with their method; test files are not client code', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-callsites-'));
  t.after(() => fs.rmSync(root, {recursive: true}));
  fs.writeFileSync(path.join(root, 'a.ts'), [
    'const root = "/manage";',
    'request({ method: "POST", url: "/cart/items", data: input });',
    'request({ url: `/orders/${encodeURIComponent(id)}/pay`, method: "PATCH" });',
    'request({ method: "GET", url: `${root}/entries/${id ?? other}/media` });',
    'const other = active ? "/me" : "/you"; go({ method: "DELETE" });',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'a.test.ts'), 'request({ url: "/only-in-a-test" });');
  const sites = tsHttpCallsites(root, ['a.ts', 'a.test.ts'], '/', '/api/v1');
  const has = (p: string, method?: string) => sites.some(s => matches(s.path, p) && (s as any).method === method);
  assert.ok(has('/api/v1/cart/items', 'POST') && has('/api/v1/orders/{id}/pay', 'PATCH') && has('/api/v1/manage/entries/{id}/media', 'GET') && has('/api/v1/me'), JSON.stringify(sites));
  assert.ok(!sites.some(s => /only-in-a-test/.test(s.path)));
  assert.ok(!has('/api/v1/manage'), 'a path constant that templates build on is not a call');
});

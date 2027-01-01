import assert from 'node:assert/strict';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import test from 'node:test';
import {authRecipeSchema} from '../../packages/contracts/src/index.ts';
import {loginRequest, signIn} from '../../packages/worker/src/engines/api/auth.ts';
import {TargetClient} from '../../packages/worker/src/shared/http-client.ts';

/** A small app that behaves like a Laravel web app: an encoded CSRF cookie that changes at sign-in, and guest sessions. */
async function app(t: any) {
  const server = http.createServer((req, res) => {
    const cookies = Object.fromEntries((req.headers.cookie ?? '').split('; ').filter(Boolean).map(c => c.split(/=(.*)/s).slice(0, 2)));
    const set = (session: string, token: string) => res.setHeader('set-cookie', [`XSRF-TOKEN=${encodeURIComponent(token)}; path=/`, `app_session=${session}; path=/; httponly`]);
    if (req.method === 'GET' && req.url === '/login') { set('guest', 'tok==guest'); return res.end('<form>'); }
    if (req.method === 'GET' && req.url === '/bare') return res.end('no cookie');
    const session = cookies.app_session, header = req.headers['x-xsrf-token'];
    if (header !== `tok==${session}`) { res.statusCode = 419; return res.end('{}'); }
    let text = '';
    req.on('data', d => text += d).on('end', () => {
      if (req.url === '/login' || req.url === '/staff/login') {
        const body = JSON.parse(text), who = req.url === '/login' ? 'owner' : 'staff';
        if (body.username !== who || body.password !== 'right') { set('guest', 'tok==guest'); res.statusCode = 422; return res.end('{}'); }
        set('signed-' + who, 'tok==signed-' + who); res.statusCode = 302; res.setHeader('location', '/app'); return res.end();
      }
      res.end(JSON.stringify({session}));
    });
  }).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const client = new TargetClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, {id: 'job', environment: {kind: 'local', safety: {allowMutatingHttp: true, maxRequestsPerMinute: 600}, config: {}}});
  t.after(async () => { await client.close(); server.close(); });
  return client;
}
const recipe = (extra = {}) => authRecipeSchema.parse({kind: 'session-csrf', primePath: '/login', loginPath: '/login', roleLoginPaths: {admin: '/staff/login'},
  body: {username: '{{username}}', password: '{{password}}'}, cookieName: 'app_session', ...extra});

test('a cookie session with a CSRF token signs in and can write afterwards', async t => {
  const client = await app(t);
  for (const [role, username] of [['userA', 'owner'], ['admin', 'staff']] as const) {
    const {headers} = await signIn(client, recipe(), {username, password: 'right'}, role);
    const r = await client.request('POST', '/save', {body: {}, headers});
    assert.equal(r.json.session, 'signed-' + username, 'the write runs in the signed-in session, not in the guest one');
  }
});

test('a wrong password is never taken for a session, although guests get a session cookie too', async t => {
  const client = await app(t);
  await assert.rejects(signIn(client, recipe(), {username: 'owner', password: 'wrong'}, 'userA'), /failed with HTTP 422/);
  assert.deepEqual((await loginRequest(client, recipe(), {username: 'owner', password: 'wrong'})).cookies, []);
});

test('a page without the CSRF cookie is named in the error', async t => {
  await assert.rejects(signIn(await app(t), recipe({primePath: '/bare'}), {username: 'owner', password: 'right'}, 'userA'), /\/bare \(HTTP 200\) sets no XSRF-TOKEN cookie/);
});

// The stored-text check of the penetration suite, with a real browser and a small app that shows what others wrote.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import {apiSecuritySchema} from '../../packages/contracts/src/index.ts';
import {apiSecurity} from '../../packages/worker/src/engines/api/security/index.ts';

const esc = (t: string) => t.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
/** `/raw` shows the text as code, `/guarded` too but with a policy that stops scripts, `/safe` as text, `/clean` without tags, `/hidden` never, `/late` as code but not at the first load. */
async function app() {
  let late = 0;
  const notes: string[] = [], drafts = new Map<string, {text: string; version: number}>();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x'), all = notes.join('\n');
    const page = (body: string, headers = {}) => res.writeHead(200, {'content-type': 'text/html', ...headers}).end(`<!doctype html><title>Notes</title><body><h1>Notes</h1>${body}`);
    const json = (status: number, body: unknown) => res.writeHead(status, {'content-type': 'application/json'}).end(JSON.stringify(body));
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    if (url.pathname === '/spec') return json(200, {openapi: '3.0.0', paths: {}});
    if (req.method === 'POST' && url.pathname === '/notes') return notes.push(body.text), json(201, {id: 'n1'});
    if (req.method === 'POST' && url.pathname === '/strict') return json(/</.test(body.text) ? 422 : 201, {});
    if (req.method === 'POST' && url.pathname === '/broken') return json(500, {});
    if (req.method === 'POST' && url.pathname === '/folders') return json(201, {data: {id: 'f1'}});
    if (req.method === 'POST' && url.pathname === '/folders/f1/drafts') return drafts.set('d1', {text: body.text, version: 3}), json(201, {data: {id: 'd1', version: 3}});
    if (req.method === 'POST' && url.pathname === '/drafts/d1/publish') return Number(body.version) === 3 ? (notes.push(drafts.get('d1')!.text), json(200, {})) : json(409, {});
    if (url.pathname === '/raw') return page(all);
    if (url.pathname === '/guarded') return page(all, {'content-security-policy': "script-src 'none'"});
    if (url.pathname === '/safe') return page(`<button onclick="document.getElementById('n').hidden=false">Show</button><p id="n" hidden>${esc(all)}</p>`);
    if (url.pathname === '/clean') return page(all.replace(/<[^>]*>/g, ''));
    if (url.pathname === '/hidden') return page('');
    if (url.pathname === '/late') return page(late++ ? all : '');
    res.writeHead(404).end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return {server, origin: `http://127.0.0.1:${(server.address() as any).port}`};
}

const store = {path: '/notes', body: {text: '{{payload}}'}};
const show = [{click: {role: 'button', name: 'Show'}}];
const CASES: [name: string, stored: object, status: string, severity?: string][] = [
  ['runs as code', {store, page: '/raw'}, 'failed', 'P1'],
  ['becomes an element, but a policy stops its code', {store, page: '/guarded'}, 'failed', 'P2'],
  ['is shown as text after a click', {store, page: '/safe', do: show}, 'passed'],
  ['loses its tag', {store, page: '/clean'}, 'passed'],
  ['is never shown', {store, page: '/hidden'}, 'blocked'],
  ['is missing at the first load only', {store, page: '/late'}, 'failed', 'P1'],
  ['is refused, an ordinary one is taken', {store: {...store, path: '/strict'}, page: '/hidden'}, 'passed'],
  ['cannot be stored at all', {store: {...store, path: '/broken'}, page: '/hidden'}, 'blocked'],
  ['is published in several steps', {before: [{path: '/folders', keep: {folder: 'data.id'}}], store: {...store, path: '/folders/{{folder}}/drafts', keep: {version: 'data.version'}},
    after: [{path: '/drafts/{{id}}/publish', body: {version: '{{version}}'}}], page: '/raw'}, 'failed', 'P1'],
  ['cannot be published', {store, after: [{path: '/drafts/none/publish', body: {}}], page: '/raw'}, 'blocked'],
];

test('text of one person on the page of another', async t => {
  // Every case has its own app: an earlier text would run on the page of a later one.
  await Promise.all([0, 1].map(async part => {
    for (const [name, stored, status, severity] of CASES.filter((_, i) => i % 2 === part)) await t.test(name, async () => {
      const {server, origin} = await app();
      try {
        const security = apiSecuritySchema.parse({penetration: {stored: [{name: 'Note', ...stored}]}}), web = {name: 'local', kind: 'local', origin};
        const r = await apiSecurity({id: crypto.randomUUID(), input: {suite: 'penetration'},
          project: {environments: [web], targets: [{kind: 'api', id: 'fx', environment: 'local', schemaPath: '/spec', security, pages: {environment: 'local', signIn: {}}}]},
          environment: {name: 'local', kind: 'local', safety: {allowMutatingHttp: true, maxRequestsPerMinute: 60_000}, config: {origin, tls: {}, accounts: {}}}} as any);
        const found = r.assertions.filter((a: any) => a.probe.defectClass === 'stored-script');
        assert.deepEqual(found.map((a: any) => [a.status, a.severity]), [[status, severity]], JSON.stringify(found));
      } finally { server.close(); server.closeAllConnections(); }
    });
  }));
});

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import {SECURITY_CLASSES, SECURITY_SUITES, TEST_TYPES, apiSecuritySchema, countsFor, decide, safetyPolicySchema} from '../../packages/contracts/src/index.ts';
import {credentialResolver} from '../../packages/worker/src/shared/credentials.ts';
import {apiSecurity} from '../../packages/worker/src/engines/api/security/index.ts';
import {KEPT, jpegWithDetails, png} from '../../packages/worker/src/engines/api/security/files.ts';
import {fieldsWith, sensitiveFields} from '../../packages/worker/src/engines/api/security/privacy.ts';
import {runsScripts} from '../../packages/worker/src/engines/api/security/uploads.ts';
import {conditionDecides, gaveAway, withText} from '../../packages/worker/src/engines/api/security/penetration.ts';
import {isSettingsFile, unsafeSettings} from '../../packages/worker/src/engines/security/settings.ts';

const PEOPLE: Record<string, string> = {a: 'ann@fx.test', b: 'ben@fx.test', x: 'lock@fx.test'};
const sign = (text: string) => crypto.createHmac('sha256', 'fx').update(text).digest('base64url');
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** A small API with JWT sessions. Every name in `flaws` breaks one thing; without any it behaves. */
async function app(flaws: string[]) {
  const has = (f: string) => flaws.includes(f), ended = new Set<string>(), used = new Set<string>(), fails = new Map<string, number>(), codes = new Map<string, number>();
  const files = new Map<string, {type: string; data: Buffer; owner: string}>();
  const make = (who: string, sid: string, kind: string) => { const t = `${b64({alg: 'HS256'})}.${b64({who, sid, kind, jti: crypto.randomUUID(), iat: 1, exp: 4e9})}`; return `${t}.${sign(t)}`; };
  const read = (token: string | undefined, kind: string) => {
    const [h, c, s] = (token ?? '').split('.');
    if (!h || !c) return undefined;
    const claims = JSON.parse(Buffer.from(c, 'base64url').toString()), alg = JSON.parse(Buffer.from(h, 'base64url').toString()).alg;
    if (sign(`${h}.${c}`) !== s && !(has('unsigned') && alg === 'none') && !has('no-signature-check')) return undefined;
    return (claims.kind === kind || has('any-token')) ? claims : undefined;
  };
  const session = (token: string | undefined) => { const c = read(token, 'access'); return c && (has('access-lives') || !ended.has(c.sid)) && (has('others-live') || !ended.has('all:' + c.who + ':' + c.sid)) ? c : undefined; };
  let busy = false;
  const sessions = new Map<string, Set<string>>();
  const tokensFor = (who: string, sid: string) => ({access: make(who, sid, 'access'), refresh: make(who, sid, 'refresh')});
  const op = (params: string[] = [], isPublic = true, body = false) => ({...(isPublic ? {} : {security: [{bearer: []}]}), parameters: params.map(name => ({name, in: 'query', schema: {type: 'string'}})),
    ...(body ? {requestBody: {content: {'application/json': {schema: {type: 'object', required: ['text'], properties: {text: {type: 'string'}}}}}}} : {}), responses: {200: {description: 'ok'}}});
  const spec = {openapi: '3.0.0', info: {title: 'fx', version: '1'}, paths: {'/items': {get: op(['q', 'file', 'next'])}, '/me': {get: op([], false)}, '/friends': {get: op([], false)}, '/team': {get: op()}, '/notes': {post: op([], false, true)}}, components: {securitySchemes: {bearer: {type: 'http', scheme: 'bearer'}}}};
  const server = http.createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const d of req) parts.push(d as Buffer);
    const raw = Buffer.concat(parts), url = new URL(req.url!, 'http://x'), body = (() => { try { return JSON.parse(raw.toString()); } catch { return {}; } })();
    const send = (status: number, value: unknown, headers: Record<string, string | string[]> = {}) => res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store', ...headers}).end(typeof value === 'string' ? value : JSON.stringify(value));
    const cookie = /sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const token = (req.headers.authorization ?? '').replace('Bearer ', '') || (has('cookie-acts') ? cookie : undefined) || (has('address-token') ? url.searchParams.get('token') ?? undefined : undefined);
    const me = session(token);
    // An app that is often asked says so once before it answers, or never answers.
    if (url.pathname === '/items' && (has('always-busy') || has('busy') && (busy = !busy))) return send(429, {}, {'retry-after': '0'});
    switch (`${req.method} ${url.pathname}`) {
      case 'GET /spec': return send(200, spec);
      case 'POST /login': {
        if (has('no-login')) return send(500, {});
        const known = Object.keys(PEOPLE).find(k => PEOPLE[k] === body.email), n = fails.get(body.email) ?? 0;
        if (n >= 5 && !has('guess-login')) return send(429, {});
        if (!known && has('tells-accounts')) return send(404, {});
        if (!known || body.password !== 'right') { fails.set(body.email, n + 1); return send(401, {}); }
        const sid = crypto.randomUUID(), t = tokensFor(known, sid);
        (sessions.get(known) ?? sessions.set(known, new Set()).get(known)!).add(sid);
        return send(200, t, has('loose-cookie') || has('cookie-acts') ? {'set-cookie': [`sid=${t.access}; Path=/${has('loose-cookie') ? '; SameSite=Lax' : '; HttpOnly'}`]} : {});
      }
      case 'POST /refresh': {
        const c = read(body.refresh, 'refresh');
        if (!c || !has('refresh-lives') && ended.has(c.sid) || !has('refresh-twice') && used.has(body.refresh)) return send(401, {});
        used.add(body.refresh);
        return send(200, tokensFor(c.who, c.sid));
      }
      case 'POST /logout': if (!me) return send(401, {}); ended.add(me.sid); return send(200, {});
      case 'POST /logout-all': if (!me) return send(401, {}); for (const s of sessions.get(me.who)!) ended.add('all:' + me.who + ':' + s); return send(200, {});
      case 'GET /me': return me || has('open') ? send(200, {email: PEOPLE[me?.who ?? 'a'], ...(has('hash') ? {password_hash: '$2b$12$abcdefghijkl'} : {})}, has('shared-cache') ? {'cache-control': 'public, max-age=60'} : {}) : send(401, {});
      case 'GET /friends': return me ? send(200, {items: [{name: 'Ben', contact: has('friend-email') ? PEOPLE.b : 'b***@fx.test'}]}) : send(401, {});
      case 'GET /team': return send(200, {people: [{name: 'Ben', ...(has('public-phone') ? {phone: '+9779800000000'} : {})}], support_email: 'help@fx.test'});
      case 'GET /items': {
        if (has('refuses-all') && url.search) return send(422, {});
        const q = url.searchParams.get('q') ?? '', file = url.searchParams.get('file'), next = url.searchParams.get('next');
        if (file?.includes('etc/passwd') && has('files')) return send(200, 'root:x:0:0:root:/root:/bin/sh');
        if (next && has('redirect')) return send(302, {}, {location: next});
        if (has('sql-error') && (q.match(/'/g)?.length ?? 0) % 2) return send(500, {error: 'syntax error at or near "x"'});
        if (has('sql-silent')) return send(200, {items: /OR '1'='1'/.test(q) ? Array(9).fill({name: 'every item there is'}) : []});
        if (has('template')) return send(200, {q: q.replace('{{7*191}}', '1337')});
        return has('reflect') ? send(200, `<p>${q}</p>`, {'content-type': 'text/html'}) : send(200, {q, items: []});
      }
      case 'POST /notes': return !me ? send(401, {}) : has('sql-body') && /'/.test(body.text) ? send(500, 'sqlite3.OperationalError: near') : send(200, {id: 1});
      case 'POST /codes': {
        if (has('own-page-only') && req.headers.origin !== 'https://shop.fx.test') return send(403, {code: 'WRONG_PAGE'});
        const who = has('trusts-header') ? String(req.headers['x-forwarded-for'] ?? 'me') : 'me', n = (codes.get(who) ?? 0) + 1;
        codes.set(who, n);
        return n > 5 && !has('guess-codes') ? send(429, {}) : send(401, {});
      }
      case 'POST /files': {
        if (!me) return send(401, {});
        const type = /Content-Type: (\S+)/.exec(raw.toString('latin1'))?.[1] ?? '', start = raw.indexOf('\r\n\r\n', raw.indexOf('filename=')) + 4, data = raw.subarray(start, raw.lastIndexOf('\r\n--'));
        const picture = data.subarray(1, 4).toString() === 'PNG' || data.readUInt16BE(0) === 0xffd8;
        if (data.length > 50_000 && !has('any-size')) return send(413, {});
        if (!/^image\/(png|jpeg)$/.test(type) && !has('any-type') || !picture && !has('any-content') && !has('any-type')) return send(415, {});
        const id = crypto.randomUUID();
        // A careful app rebuilds the picture, which drops what does not belong to it.
        files.set(id, {type, owner: me.who, data: has('keeps-details') || has('any-type') || has('any-content') ? Buffer.from(data) : png()});
        return send(200, {id});
      }
    }
    const f = files.get(url.pathname.replace('/files/', ''));
    if (!f) return send(404, {});
    if (has('loses-photos') && f.type === 'image/jpeg') return send(500, {});
    if (!has('open-files') && me?.who !== f.owner) return send(403, {});
    res.writeHead(200, {'content-type': f.type}).end(f.data);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return {server, origin: `http://127.0.0.1:${(server.address() as any).port}`};
}

const SECURITY = {
  session: {role: 'userA', probe: '/me', signOut: {path: '/logout'}, refresh: {path: '/refresh', body: {refresh: '{{refresh}}'}, tokenField: 'refresh', accessField: 'access'}, signOutEverywhere: {path: '/logout-all'}},
  privacy: {intended: [{path: '/team', field: 'support_email', reason: 'the address of the help desk'}]},
  limits: [{name: 'Guessing codes', path: '/codes', body: {code: '{{n}}'}, attempts: 10}],
  uploads: [{name: 'Picture', role: 'userA', path: '/files', field: 'file', accepts: 'png', idField: 'id', view: '/files/{id}', private: {stranger: 'userB'}, maxBytes: 50_000}],
};
async function run(suite: string, flaws: string[], security: unknown = SECURITY, signIn = true) {
  const {server, origin} = await app(flaws);
  credentialResolver.resolve = async (_job, ref) => ({email: PEOPLE[ref.at(-1)!]!, password: 'right'});
  const ref = (k: string) => 'bao:testingagent/targets/fx/' + k;
  try {
    return await apiSecurity({id: crypto.randomUUID(), input: {suite}, project: {targets: [{kind: 'api', id: 'fx', environment: 'local', schemaPath: '/spec', security, auth: {kind: 'bearer-json', loginPath: '/login', body: {email: '{{email}}', password: '{{password}}'}, tokenPaths: ['access'], successStatuses: [200]}}]},
      environment: {name: 'local', kind: 'local', safety: {allowMutatingHttp: true, maxRequestsPerMinute: 60_000}, config: {origin, tls: {}, accounts: signIn ? {userA: ref('a'), userB: ref('b'), bruteforce: ref('x')} : {}}}});
  } finally { server.close(); server.closeAllConnections(); }
}
const failed = (r: any) => [...new Set(r.assertions.filter((a: any) => a.status === 'failed').map((a: any) => a.probe.defectClass))].sort();

test('a careful app gets no finding, and every check reached a verdict', {concurrency: true}, async t => {
  for (const suite of SECURITY_SUITES) await t.test(suite, async () => {
    const r = await run(suite, []);
    assert.deepEqual(r.assertions.filter((a: any) => a.status !== 'passed'), []);
    assert.equal(r.status, 'passed', r.summary);
    assert.ok(r.assertions.length > 2);
  });
});

const PLANTED: [suite: string, flaw: string, classes: string[]][] = [
  ['authentication-session', 'open', ['forged-token-accepted', 'refresh-token-as-access', 'session-not-required', 'session-survives-sign-out', 'session-survives-sign-out-everywhere', 'token-in-address-accepted']],
  ['authentication-session', 'unsigned', ['forged-token-accepted']],
  ['authentication-session', 'no-signature-check', ['forged-token-accepted']],
  ['authentication-session', 'address-token', ['token-in-address-accepted']],
  ['authentication-session', 'loose-cookie', ['session-cookie-readable']],
  ['authentication-session', 'any-token', ['refresh-token-as-access']],
  ['authentication-session', 'refresh-twice', ['refresh-token-reusable']],
  ['authentication-session', 'refresh-lives', ['refresh-token-survives-sign-out']],
  ['authentication-session', 'access-lives', ['session-survives-sign-out']],
  ['authentication-session', 'others-live', ['session-survives-sign-out-everywhere']],
  ['penetration', 'sql-error', ['sql-injection']], ['penetration', 'sql-silent', ['sql-injection']], ['penetration', 'sql-body', ['sql-injection']],
  ['penetration', 'template', ['template-injection']], ['penetration', 'reflect', ['reflected-script']], ['penetration', 'files', ['path-traversal']], ['penetration', 'redirect', ['open-redirect']],
  ['penetration', 'cookie-acts', ['forged-request-accepted']],
  ['sensitive-data', 'hash', ['secret-in-answer']], ['sensitive-data', 'public-phone', ['personal-data-exposed']], ['sensitive-data', 'friend-email', ['personal-data-exposed']], ['sensitive-data', 'shared-cache', ['private-answer-cacheable']],
  ['rate-limit-abuse', 'guess-login', ['no-login-rate-limit']], ['rate-limit-abuse', 'tells-accounts', ['user-enumeration']], ['rate-limit-abuse', 'guess-codes', ['no-rate-limit']], ['rate-limit-abuse', 'trusts-header', ['rate-limit-bypass']],
  ['file-upload', 'any-type', ['dangerous-file-accepted', 'file-content-not-checked', 'photo-details-kept']], ['file-upload', 'any-content', ['file-content-not-checked', 'photo-details-kept']], ['file-upload', 'any-size', ['oversized-file-accepted']],
  ['file-upload', 'open-files', ['private-file-exposed']], ['file-upload', 'keeps-details', ['photo-details-kept']],
];
test('each planted weakness is found, and nothing else is reported', {concurrency: 4}, async t => {
  await Promise.all(PLANTED.map(([suite, flaw, classes]) => t.test(`${suite}: ${flaw}`, async () => assert.deepEqual(failed(await run(suite, [flaw])), classes))));
});

test('every class of a suite but the browser one has a planted weakness, and belongs to one test type', () => {
  const seen = new Set(PLANTED.flatMap(p => p[2]));
  assert.deepEqual(Object.values(SECURITY_CLASSES).flat().filter(c => !c.endsWith('*') && !seen.has(c)), ['stored-script']);
  for (const cls of seen) assert.equal(TEST_TYPES.filter(t => t.runner?.engine === 'api-security' && countsFor(t.runner, cls)).length, 1, cls);
});

test('tries that are refused before the guess give no verdict, not a missing limit', async () => {
  const limits = (more: object) => ({...SECURITY, limits: [{...SECURITY.limits[0], ...more}]}), at = (r: any, cls: string) => r.assertions.filter((a: any) => a.probe.defectClass === cls).map((a: any) => a.status);
  assert.deepEqual(at(await run('rate-limit-abuse', ['own-page-only', 'guess-codes']), 'no-rate-limit'), ['blocked']);
  const own = {headers: {origin: 'https://shop.fx.test'}, reachedBy: ['401']};
  assert.deepEqual(at(await run('rate-limit-abuse', ['own-page-only', 'guess-codes'], limits(own)), 'no-rate-limit'), ['failed']);
  assert.deepEqual(at(await run('rate-limit-abuse', ['own-page-only'], limits(own)), 'no-rate-limit'), ['passed']);
  assert.deepEqual(at(await run('rate-limit-abuse', ['guess-codes'], limits({reachedBy: ['WRONG_CODE']})), 'no-rate-limit'), ['blocked']);
  const left = await run('rate-limit-abuse', ['trusts-header'], limits({senderTrusted: 'this copy lets a test choose its address'}));
  assert.deepEqual([at(left, 'no-rate-limit'), at(left, 'rate-limit-bypass')], [['passed'], []]);
});

test('"too many requests" is asked again; an app that gives no other answer is not reported as tested', async () => {
  assert.deepEqual(failed(await run('penetration', ['busy', 'sql-error'])), ['sql-injection']);
  assert.equal((await run('penetration', ['busy'])).status, 'passed');
  assert.equal((await run('penetration', ['always-busy'])).status, 'blocked');
});

test('refused values, accounts that cannot sign in and an empty declaration prove nothing', async () => {
  const refusing = await run('penetration', ['refuses-all']);
  assert.ok(!refusing.assertions.some((a: any) => a.probe.location === 'GET /items' && a.status === 'passed'));
  for (const suite of ['penetration', 'sensitive-data']) {
    const r = await run(suite, ['no-login']);
    assert.equal(r.status, 'blocked');
    assert.match(r.summary, /No session for userA/);
  }
  assert.equal((await run('penetration', [], SECURITY, false)).status, 'blocked');
  assert.equal((await run('rate-limit-abuse', [], {}, false)).status, 'blocked');
});

test('without a declaration or a working right file there is no verdict', async () => {
  assert.equal((await run('authentication-session', [], {})).status, 'blocked');
  assert.equal((await run('file-upload', [], {})).status, 'blocked');
  const wrongPath = await run('file-upload', [], {uploads: [{...SECURITY.uploads[0], path: '/nowhere'}]});
  assert.equal(wrongPath.status, 'blocked');
});

test('a photo that is taken but cannot be opened again gives no verdict about its hidden details', async () => {
  const r = await run('file-upload', ['loses-photos', 'keeps-details']);
  assert.deepEqual(r.assertions.filter((a: any) => a.probe.defectClass === 'photo-details-kept').map((a: any) => a.status), ['blocked']);
  assert.match(r.summary, /1 without a verdict/);
});

test('it refuses every environment that is not local', async () => {
  const job = {id: crypto.randomUUID(), input: {suite: 'penetration'}, project: {targets: [{kind: 'api', id: 'fx', environment: 'live'}]}, environment: {name: 'live', kind: 'staging', safety: {}, config: {origin: 'https://fx.test'}}};
  await assert.rejects(apiSecurity(job), /local environments only/);
});

test('the policy lets it run only in a local environment that allows both changes and hostile input', () => {
  const allowed = (kind: any, allowMutatingHttp: boolean, allowFuzz: boolean) => decide(kind, safetyPolicySchema.parse({allowMutatingHttp, allowFuzz}), {engine: 'api-security', testAccountsOnly: true} as any, {productionEnabled: false} as any).allowed;
  assert.deepEqual([allowed('local', true, true), allowed('local', true, false), allowed('local', false, true), allowed('staging', true, true), allowed('production', true, true)], [true, false, false, false, false]);
});

test('reports name fields, never values', () => {
  const json = {data: [{email: 'ann@fx.test', note: 'write to ann@fx.test', phone: '98******12', pin_hash: 'abc123'}, {code: 'sk_' + 'live_0123456789abcdefgh'}]};
  assert.deepEqual(sensitiveFields(json).map(f => `${f.kind} ${f.field}`), ['personal data.email', 'personal data.note', 'secret data.pin_hash', 'secret data.code']);
  assert.deepEqual(fieldsWith(json, ['ann@fx.test']), ['data.email', 'data.note']);
});

test('a file is dangerous only where a browser would run it', () => {
  const answer = (headers: Record<string, string>) => runsScripts({status: 200, headers, text: '<script>1</script>'});
  assert.equal(answer({'content-type': 'text/html'}), true);
  assert.equal(answer({'content-type': 'image/svg+xml'}), true);
  assert.equal(answer({'content-type': 'image/png'}), false);
  assert.equal(answer({'content-type': 'text/html', 'content-disposition': 'attachment; filename="a.html"'}), false);
  assert.equal(answer({'content-type': 'image/svg+xml', 'content-security-policy': "default-src 'none'; sandbox"}), false);
  assert.ok(jpegWithDetails().includes(KEPT));
});

test('text that only comes back is no finding', () => {
  const text = `ta'"<ta-probe-tag>{{7*191}}\${7*191}`;
  assert.deepEqual(gaveAway({status: 422, headers: {'content-type': 'application/json'}, text: JSON.stringify({input: text})}), []);
  assert.deepEqual(gaveAway({status: 200, headers: {'content-type': 'application/json'}, text: '{"total": 1337}'}), []);
  assert.deepEqual(withText({title: 'a', shop_id: 'b', lines: [{note: 'c', qty: 1}]}), {title: text, shop_id: 'b', lines: [{note: text, qty: 1}]});
});

test('a true/false condition that changes the answer size shows blind SQL injection', () => {
  const a = (status: number, len: number) => ({status, headers: {}, text: 'x'.repeat(len), json: undefined, ms: 0} as any);
  // plain and the always-false answer match; the always-true one returns many more rows.
  assert.equal(conditionDecides(a(200, 100), a(200, 400), a(200, 90)), true);
  // an ordinary search treats the condition as text and answers alike: no finding.
  assert.equal(conditionDecides(a(200, 100), a(200, 100), a(200, 100)), false);
  // a server error or a refusal says nothing.
  assert.equal(conditionDecides(a(200, 100), a(500, 400), a(200, 90)), false);
});

test('declarations are checked', () => {
  assert.equal(apiSecuritySchema.safeParse({}).success, true);
  assert.equal(apiSecuritySchema.safeParse({penetration: {pages: ['/search']}}).success, false);
  assert.equal(apiSecuritySchema.safeParse({uploads: [{name: 'x', role: 'userA', path: '/f'}]}).success, false);
});

test('unsafe settings are found in live settings only', () => {
  const rules = (file: string, text: string) => unsafeSettings(file, text).map(u => u.rule);
  assert.deepEqual(rules('config/production.json', '{"server": {"debug": true}}'), ['debug']);
  assert.deepEqual(rules('config/production.json', '{"debug": false, "level": "info"}'), []);
  assert.deepEqual(rules('compose.yml', 'services:\n  db:\n    image: postgres:17\n    ports: ["5432:5432"]\n    environment:\n      POSTGRES_PASSWORD: hunter22\n  api:\n    privileged: true\n    volumes: ["/var/run/docker.sock:/s"]\n    environment: ["DEBUG=1", "SECRET_KEY=${KEY:-abc}"]\n'),
    ['open-store db', 'fixed-password db POSTGRES_PASSWORD', 'privileged api', 'docker-socket api', 'debug', 'default-password api SECRET_KEY']);
  assert.deepEqual(rules('compose.yml', 'services:\n  db:\n    image: postgres:17\n    ports: ["127.0.0.1:5432:5432"]\n    environment:\n      POSTGRES_PASSWORD: ${DB_PASSWORD:?set it}\n'), []);
  assert.deepEqual(rules('Dockerfile', 'FROM node:24\nUSER node\nFROM nginx:1\nCOPY . .\n'), ['runs-as-root']);
  assert.deepEqual(rules('Dockerfile', 'FROM node:24\nUSER node\n'), []);
  assert.deepEqual(rules('deploy/nginx.conf', 'ssl_protocols TLSv1 TLSv1.2;\nautoindex on;'), ['folder-listing', 'old-tls']);
  assert.deepEqual(rules('deploy/nginx.conf', 'ssl_protocols TLSv1.2 TLSv1.3;\n# autoindex on;'), []);
  assert.deepEqual(['compose.dev.yml', 'tests/compose.yml', 'config/production.json', 'package.json', 'Dockerfile'].map(isSettingsFile), [false, false, true, false, true]);
});

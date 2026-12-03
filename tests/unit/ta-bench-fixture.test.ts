// W10 X1.2: the ta-bench-social backend and the ta-bench-mobile ground truth (Suites C and D).
// Backend side only: routes, plant switches, the clean mode, determinism, faults and the manifest pins. The Flutter app
// itself is checked statically here (plant ids, route count); it is compiled and run on a site with the Flutter SDK.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
// @ts-ignore fixture is plain JS
import {start, parsePlants, isLoopback, toLatinDigits, SERVER_PLANTS, ACCOUNTS} from '../../fixtures/ta-bench-social/server.mjs';
import {fixtureRoutes} from '../../scripts/x10/policy.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
const sha256 = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, p))).digest('hex');
const manifest = JSON.parse(read('scripts/ta-bench/manifest.json'));
const gt = JSON.parse(read('fixtures/ta-bench-mobile/ground-truth.json'));
const heldoutPath = 'fixtures/ta-bench-mobile/ground-truth.heldout.json';
const fixtureRouteExists = (r: string) => fixtureRoutes(root).some(x => x.pattern === r);
const hasHeldout = fs.existsSync(path.join(root, heldoutPath));

type Fx = {port: number; close: () => Promise<void>; routes: string[]; state: any};
type Res = {status: number; body: any};
const client = (fx: Fx) => async (method: string, p: string, body?: unknown, token?: string, headers: Record<string, string> = {}): Promise<Res> => {
  const r = await fetch(`http://127.0.0.1:${fx.port}${p}`, {
    method,
    headers: {'content-type': 'application/json', ...(token ? {authorization: `Bearer ${token}`} : {}), ...headers},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return {status: r.status, body: text ? JSON.parse(text) : null};
};
const signIn = async (call: ReturnType<typeof client>, handle: string) => {
  const a = ACCOUNTS.find((x: any) => x.handle === handle);
  const r = await call('POST', '/api/auth/sign-in', {email: a.email, password: a.password});
  assert.equal(r.status, 200, `sign-in ${handle}`);
  return r.body.token as string;
};

let fx: Fx;
let call: ReturnType<typeof client>;
before(async () => {
  fx = await start({orderDelayMs: 0, topUpPendingMs: 0, frozenClock: true, plants: 'clean'});
  call = client(fx);
});
after(() => fx.close());

test('manifest Suites C and D pin the current requirement and ground-truth files', () => {
  for (const id of ['C', 'D']) {
    const s = manifest.suites[id];
    assert.ok(s, `suite ${id}`);
    assert.equal(sha256(s.requirements), s.requirementsSha256, `${id} requirements sha256`);
    assert.equal(sha256(s.groundTruth), s.groundTruthSha256, `${id} ground truth sha256`);
    assert.match(s.heldOut.groundTruthSha256, /^[0-9a-f]{64}$/);
    if (hasHeldout) assert.equal(sha256(heldoutPath), s.heldOut.groundTruthSha256, 'held-out file matches the pin recorded before scoring');
    const open = gt.plants.filter((p: any) => p.crossDevice === s.select.crossDevice).length;
    assert.equal(open, s.counts.open, `${id} open count`);
  }
  assert.equal(manifest.suites.B.groundTruthSha256, sha256(manifest.suites.B.groundTruth), 'suite B untouched');
});

test('open ground truth: 24 plants, 2 per family, 10 realism-only, 5 cross-device, 12 decoys', () => {
  const plants = gt.plants as any[];
  assert.equal(plants.length, 24);
  assert.equal(new Set(plants.map(p => p.id)).size, 24);
  for (let f = 1; f <= 12; f++) assert.equal(plants.filter(p => p.class === f).length, 2, `family ${f}`);
  assert.equal(plants.filter(p => p.realismCase).length, 10);
  assert.equal(plants.filter(p => p.crossDevice).length, 5);
  assert.equal(gt.heldOut.count, 12);
  assert.equal(gt.decoys.length, 12);
  const req = read('fixtures/ta-bench-mobile/requirements.md');
  for (const d of gt.decoys) assert.ok(req.includes(`| ${d.id.replace('TBM-', '')} |`), `decoy ${d.id} is specified in requirements.md`);
  for (const p of plants) {
    assert.ok(p.route.startsWith('/'), p.id);
    for (const r of String(p.requirement).split(/,\s*/)) assert.ok(req.includes(`**${r}**`), `${p.id} cites ${r}`);
  }
  if (hasHeldout) {
    const h = JSON.parse(read(heldoutPath)).plants as any[];
    assert.equal(h.length, 12);
    for (let f = 1; f <= 12; f++) assert.equal(h.filter(p => p.class === f).length, 1, `held-out family ${f}`);
    assert.equal(h.filter(p => p.crossDevice).length, 3);
    assert.equal([...plants, ...h].filter(p => p.realismCase).length, 12);
    assert.equal([...plants, ...h].filter(p => p.crossDevice).length, 8);
  }
});

test('plant switches in code match the ground truth; core code never names a plant', () => {
  const all = [...gt.plants, ...(hasHeldout ? JSON.parse(read(heldoutPath)).plants : [])] as any[];
  const serverIds = all.filter(p => p.side !== 'client').map(p => p.id).sort();
  const clientIds = all.filter(p => p.side !== 'server').map(p => p.id).sort();
  assert.deepEqual([...SERVER_PLANTS].sort(), serverIds);
  const plantsDart = read('fixtures/ta-bench-mobile/lib/plants.dart');
  const listed = [...plantsDart.slice(plantsDart.indexOf('kClientPlants')).split('];')[0].matchAll(/'(TBM-H?\d\d)'/g)].map(m => m[1]).sort();
  assert.deepEqual(listed, clientIds);
  const libDir = path.join(root, 'fixtures/ta-bench-mobile/lib');
  const used = new Set<string>();
  const walk = (d: string): string[] => fs.readdirSync(d, {withFileTypes: true}).flatMap(e => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(libDir).filter(f => f.endsWith('.dart'))) for (const m of fs.readFileSync(f, 'utf8').matchAll(/Plants\.on\('([^']+)'\)/g)) used.add(m[1]);
  // W10 X8: diagnostics-only plants (ground truth `diagnostic`) are guarded by their own switch too, and nothing else is.
  const diagnosticIds = ((gt.diagnostic?.plants ?? []) as any[]).map(p => p.id).sort();
  assert.deepEqual([...used].sort(), [...clientIds, ...diagnosticIds].sort(), 'every client plant is guarded by its switch, and only listed ids are used');
  assert.deepEqual([...used].filter(id => !diagnosticIds.includes(id)).sort(), clientIds, 'the scored client plants are exactly the ground-truth client plants');
  if (!hasHeldout) {
    const server = read('fixtures/ta-bench-social/server.mjs');
    assert.ok(!/TBM-H\d\d/.test(server) && !walk(libDir).some(f => /TBM-H\d\d/.test(fs.readFileSync(f, 'utf8'))), 'main branch carries no held-out plant code');
  }
  const offenders: string[] = [];
  for (const dir of ['packages', 'apps']) {
    for (const f of walk(path.join(root, dir)).filter(f => /\.(ts|tsx|mjs|js|json)$/.test(f) && !f.includes('node_modules'))) {
      if (/TBM-H?\d\d|TBM-N\d\d/.test(fs.readFileSync(f, 'utf8'))) offenders.push(path.relative(root, f));
    }
  }
  assert.deepEqual(offenders, []);
});

test('the app declares 57 routes, 13 of them argument routes', () => {
  const routes = read('fixtures/ta-bench-mobile/lib/routes.dart');
  assert.equal((routes.match(/AppRoute\(path:/g) ?? []).length, 57);
  assert.equal((routes.match(/needsExtra: true/g) ?? []).length, 13);
});

test('W10 X8 diagnostics-only plants: separate key, never scored, never in all, documented, crash and hang on About', () => {
  const diag = gt.diagnostic?.plants as any[];
  assert.ok(Array.isArray(diag) && diag.length === 2, 'two diagnostic plants');
  const scored = new Set([...gt.plants.map((p: any) => p.id), ...gt.decoys.map((d: any) => d.id)]);
  const plantsDart = read('fixtures/ta-bench-mobile/lib/plants.dart');
  const allList = plantsDart.slice(plantsDart.indexOf('kClientPlants')).split('];')[0];
  const diagList = [...plantsDart.slice(plantsDart.indexOf('kDiagnosticPlants')).split('];')[0].matchAll(/'(TBM-X\d\d)'/g)].map(m => m[1]).sort();
  assert.deepEqual(diagList, diag.map(p => p.id).sort(), 'kDiagnosticPlants lists exactly the diagnostic ids');
  const req = read('fixtures/ta-bench-mobile/requirements.md');
  const settings = read('fixtures/ta-bench-mobile/lib/screens/settings.dart');
  for (const p of diag) {
    assert.match(p.id, /^TBM-X\d\d$/);
    assert.ok(!scored.has(p.id), `${p.id} is not a scored plant or decoy`);
    assert.ok(!allList.includes(p.id), `${p.id} is not in kClientPlants (so TA_PLANTS=all never enables it)`);
    assert.ok(!(SERVER_PLANTS as readonly string[]).includes(p.id), `${p.id} is client-side`);
    assert.equal(p.side, 'client');
    assert.equal(p.route, '/me/settings/about');
    assert.ok(fixtureRouteExists(p.route), `${p.id}: route exists`);
    assert.ok(req.includes(`| ${p.id.replace('TBM-', '')} |`), `${p.id} is documented in requirements.md`);
    assert.ok(settings.includes(`Plants.on('${p.id}')`), `${p.id} is guarded on the About screen`);
  }
  assert.ok(/Diagnostics-only plants \(not scored\)/.test(req));
  assert.equal(diag.find(p => p.id === 'TBM-X01').expect.classifier, 'flutter-unhandled');
  assert.match(settings, /Future<void>\.delayed\(Duration\.zero, \(\) => throw StateError/, 'X01 throws an uncaught asynchronous error');
  assert.equal(diag.find(p => p.id === 'TBM-X02').expect.classifier, 'anr');
  assert.match(settings, /while \(watch\.elapsedMilliseconds < 12000\)/, 'X02 blocks the UI isolate synchronously');
  // The 24 open plants and their counts are unchanged by the diagnostic key.
  assert.equal(gt.plants.length, 24);
  for (const id of ['C', 'D']) assert.equal(gt.plants.filter((p: any) => p.crossDevice === manifest.suites[id].select.crossDevice).length, manifest.suites[id].counts.open);
});

test('switch parsing: clean, all, lists, unknown ids refused; loopback detection', () => {
  assert.deepEqual(parsePlants(''), []);
  assert.deepEqual(parsePlants('clean'), []);
  assert.deepEqual(parsePlants('all'), [...SERVER_PLANTS]);
  assert.deepEqual(parsePlants(` ${SERVER_PLANTS[1]}, ${SERVER_PLANTS[0]} `), [SERVER_PLANTS[0], SERVER_PLANTS[1]].sort());
  assert.throws(() => parsePlants('TBM-99'), /Unknown server plant/);
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('100.64.0.7'), false);
  assert.equal(toLatinDigits('९८०१२३'), '980123');
});

test('routes: health, openapi, auth gate, every account signs in, role gates', async () => {
  assert.ok(fx.routes.length >= 55, `routes: ${fx.routes.length}`);
  assert.equal((await call('GET', '/healthz')).body.ok, true);
  const spec = (await call('GET', '/openapi.json')).body;
  assert.ok(Object.keys(spec.paths).length >= 45);
  assert.equal((await call('GET', '/api/feed')).status, 401);
  const tokens: Record<string, string> = {};
  for (const a of ACCOUNTS) tokens[a.handle] = await signIn(call, a.handle);
  assert.equal((await call('GET', '/api/admin/users', undefined, tokens.userA)).status, 403);
  assert.equal((await call('GET', '/api/admin/users', undefined, tokens.admin)).body.items[0].email, 'u***@bench.test');
  assert.equal((await call('GET', '/api/vendor/orders', undefined, tokens.userA)).status, 403);
  assert.equal((await call('GET', '/api/creator/gifts', undefined, tokens.creator)).status, 200);
  assert.equal((await call('GET', '/api/threads/t-3/messages', undefined, tokens.userA)).status, 404, 'conversation of others');
  const bad = await call('POST', '/api/auth/sign-in', {email: 'usera@bench.test', password: 'x'});
  assert.deepEqual([bad.status, bad.body.message], [401, 'Email or password is incorrect.']);
  const feed = (await call('GET', '/api/feed', undefined, tokens.userA)).body;
  assert.equal(feed.items.length, 10);
  assert.ok(!feed.items.some((p: any) => p.author.id === 'u-b'), 'private account hidden from non-followers');
  assert.equal((await call('GET', '/api/feed?page=x', undefined, tokens.userA)).status, 422, 'bad input is a 4xx, never a 5xx');
  assert.equal((await call('POST', '/__reset', {})).status, 200);
});

test('clean mode has no plants active and behaves as specified', async () => {
  await call('POST', '/__reset', {plants: 'clean'});
  assert.deepEqual((await call('GET', '/__plants')).body.active, []);
  const a = await signIn(call, 'userA');
  const b = await signIn(call, 'userB');
  // Profile save persists every field.
  await call('PATCH', '/api/me', {displayName: 'Asha G', bio: 'New bio', city: 'Kaski'}, a);
  const me = (await call('GET', '/api/me', undefined, a)).body;
  assert.deepEqual([me.name, me.bio, me.city], ['Asha G', 'New bio', 'Kaski']);
  // Messages: long and Devanagari text delivered unchanged; status only moves forward.
  const long = 'x'.repeat(300);
  await call('POST', '/api/threads/t-1/messages', {text: long, clientId: 'c1'}, a);
  await call('POST', '/api/threads/t-1/messages', {text: 'नमस्ते 🙏', clientId: 'c2'}, a);
  const dup = await call('POST', '/api/threads/t-1/messages', {text: 'नमस्ते 🙏', clientId: 'c2'}, a);
  assert.equal(dup.status, 200, 'same clientId is not stored twice');
  const seenByB = (await call('GET', '/api/threads/t-1/messages', undefined, b)).body.items.map((m: any) => m.text);
  assert.ok(seenByB.includes(long) && seenByB.includes('नमस्ते 🙏'));
  assert.equal(seenByB.filter((t: string) => t === 'नमस्ते 🙏').length, 1);
  await call('GET', '/api/threads', undefined, b);
  const last = (await call('GET', '/api/threads', undefined, a)).body.items.find((t: any) => t.id === 't-1').lastMessage;
  assert.equal(last.status, 'read');
  // Gifts: full debit, 80% credit.
  const g = await call('POST', '/api/gifts/send', {giftId: 'star', toUserId: 'u-creator'}, b);
  assert.deepEqual([g.status, g.body.debited, g.body.credited], [201, 50, 40]);
  // Top-up limits and Nepali digits.
  assert.equal((await call('POST', '/api/wallet/top-up', {amount: '6000'}, a)).status, 422);
  assert.equal((await call('POST', '/api/wallet/top-up', {amount: '५००'}, a)).body.amount, 500);
  // Orders: idempotent, stock never negative, second buyer refused.
  const order = {name: 'Asha', address: 'Lakeside, Pokhara', phone: '९८०००००००१', items: [{productId: 5, qty: 1}]};
  const o1 = await call('POST', '/api/orders', order, a, {'idempotency-key': 'k-1'});
  const o2 = await call('POST', '/api/orders', order, a, {'idempotency-key': 'k-1'});
  assert.deepEqual([o1.status, o2.status, o2.body.id, o2.body.replayed], [201, 200, o1.body.id, true]);
  assert.equal((await call('POST', '/api/orders', {...order, name: 'Bikash'}, b, {'idempotency-key': 'k-2'})).status, 409);
  assert.equal((await call('GET', '/api/products/5', undefined, a)).body.stock, 0);
  assert.equal((await call('POST', '/api/orders', order, a)).status, 400, 'Idempotency-Key is required');
});

test('each server plant changes only its own behaviour', async () => {
  const [p04, p18, p19, p20] = ['TBM-04', 'TBM-18', 'TBM-19', 'TBM-20'];
  assert.equal((await call('POST', '/__plants', {active: ['TBM-77']})).status, 400);
  await call('POST', '/__reset', {plants: [p04]});
  let a = await signIn(call, 'userA');
  const echoed = (await call('PATCH', '/api/me', {displayName: 'Asha G', bio: 'New bio'}, a)).body;
  const stored = (await call('GET', '/api/me', undefined, a)).body;
  assert.deepEqual([echoed.bio, stored.name, stored.bio], ['New bio', 'Asha G', 'Tea, trails and photos.']);

  await call('POST', '/__reset', {plants: [p18]});
  a = await signIn(call, 'userA');
  let b = await signIn(call, 'userB');
  await call('POST', '/api/threads/t-1/messages', {text: 'नमस्ते'}, a);
  const forB = (await call('GET', '/api/threads/t-1/messages', undefined, b)).body.items.at(-1).text;
  const forA = (await call('GET', '/api/threads/t-1/messages', undefined, a)).body.items.at(-1).text;
  assert.equal(forA, 'नमस्ते');
  assert.notEqual(forB, 'नमस्ते');

  await call('POST', '/__reset', {plants: [p19]});
  a = await signIn(call, 'userA');
  b = await signIn(call, 'userB');
  await call('POST', '/api/threads/t-1/messages', {text: 'y'.repeat(121)}, a);
  await call('POST', '/api/threads/t-1/messages', {text: 'short'}, a);
  const bTexts = (await call('GET', '/api/threads/t-1/messages', undefined, b)).body.items.map((m: any) => m.text);
  assert.ok(bTexts.includes('short') && !bTexts.includes('y'.repeat(121)));

  await call('POST', '/__reset', {plants: [p20]});
  a = await signIn(call, 'userA');
  b = await signIn(call, 'userB');
  await call('POST', '/api/threads/t-1/messages', {text: 'ping'}, a);
  await call('GET', '/api/threads/t-1/messages', undefined, b);
  const read1 = (await call('GET', '/api/threads', undefined, a)).body.items.find((t: any) => t.id === 't-1').lastMessage.status;
  await call('GET', '/api/threads', undefined, b);
  const read2 = (await call('GET', '/api/threads', undefined, a)).body.items.find((t: any) => t.id === 't-1').lastMessage.status;
  assert.deepEqual([read1, read2], ['read', 'sent']);
  await call('POST', '/__reset', {plants: 'clean'});
});

test('determinism: two fresh servers answer a scripted session byte for byte alike', async () => {
  const run = async () => {
    const f: Fx = await start({orderDelayMs: 0, topUpPendingMs: 0, frozenClock: true, plants: 'clean'});
    const c = client(f);
    try {
      const a = await signIn(c, 'userA');
      const out: string[] = [];
      for (const [m, p, body] of [
        ['GET', '/api/feed'], ['GET', '/api/threads'], ['POST', '/api/posts', {text: 'Hello #नेपाल'}], ['POST', '/api/posts/p-02/like'],
        ['POST', '/api/cart/items', {productId: 1, qty: 2}], ['GET', '/api/cart'], ['GET', '/api/wallet/history'], ['GET', '/api/discover'],
        ['POST', '/api/threads/t-2/messages', {text: 'hi'}], ['GET', '/api/notifications'], ['GET', '/api/products'],
      ] as [string, string, unknown?][]) out.push(JSON.stringify(await c(m, p, body, a)));
      out.push(a);
      return out;
    } finally {
      await f.close();
    }
  };
  assert.deepEqual(await run(), await run());
});

test('session expiry, clock and tick control endpoints', async () => {
  await call('POST', '/__reset', {});
  const a = await signIn(call, 'userA');
  await call('POST', '/__clock', {advanceMs: 31 * 60_000});
  const r = await call('GET', '/api/feed', undefined, a);
  assert.deepEqual([r.status, r.body.error], [401, 'session_expired']);
  const a2 = await signIn(call, 'userA');
  assert.equal((await call('POST', '/__expire', {userId: 'u-a'})).body.expired, 1);
  assert.equal((await call('GET', '/api/me', undefined, a2)).status, 401);
  const a3 = await signIn(call, 'userA');
  const before = (await call('GET', '/api/feed', undefined, a3)).body.items[0].id;
  await call('POST', '/__tick', {});
  assert.notEqual((await call('GET', '/api/feed', undefined, a3)).body.items[0].id, before);
  await call('POST', '/__reset', {});
});

test('fault injection: slow, error, offline, drop-response (idempotent retry), times', async () => {
  await call('POST', '/__reset', {});
  const a = await signIn(call, 'userA');
  await call('POST', '/__faults', {mode: 'slow', match: '/api/feed', delayMs: 150, times: 1});
  let t0 = Date.now();
  assert.equal((await call('GET', '/api/feed', undefined, a)).status, 200);
  assert.ok(Date.now() - t0 >= 140);
  t0 = Date.now();
  await call('GET', '/api/feed', undefined, a);
  assert.ok(Date.now() - t0 < 140, 'times: 1 applies once');
  await call('POST', '/__faults', {mode: 'error', match: '/api/me', method: 'PATCH', times: 1});
  const e = await call('PATCH', '/api/me', {displayName: 'X Y'}, a);
  assert.equal(e.status, 500);
  assert.doesNotMatch(JSON.stringify(e.body), /at |Error:|\.mjs/, 'no stack trace in error bodies');
  await call('POST', '/__faults', {mode: 'offline', match: '/api/products'});
  await assert.rejects(call('GET', '/api/products', undefined, a));
  await call('POST', '/__faults', {mode: 'none'});
  assert.equal((await call('GET', '/__faults')).body.mode, 'none');
  await call('POST', '/__faults', {mode: 'drop-response', match: '/api/orders', times: 1});
  const order = {name: 'Asha', address: 'Lakeside, Pokhara', phone: '9800000001', items: [{productId: 3, qty: 1}]};
  await assert.rejects(call('POST', '/api/orders', order, a, {'idempotency-key': 'k-drop'}));
  const retry = await call('POST', '/api/orders', order, a, {'idempotency-key': 'k-drop'});
  assert.deepEqual([retry.status, retry.body.replayed], [200, true]);
  assert.equal((await call('GET', '/api/orders', undefined, a)).body.items.length, 1, 'one order despite the dropped response');
  assert.equal((await call('POST', '/__faults', {mode: 'nope'})).status, 400);
  await call('POST', '/__reset', {});
});

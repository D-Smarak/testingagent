import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  boardCards, boardPartition, clusterKey, clusterSignature, levelFor, normalizeClusterMessage, normalizeTopFrame, novelty, promote,
  rankScore, rankedIncidentFromRow, reach, routeShape, searchBelowBoard,
  type LadderEvidence, type RankedFinding, type RankedIncident,
} from '../../packages/contracts/src/index.ts';
import {loadMigrations} from '../../apps/coordinator/src/db/migrate.ts';

const base = (over: Partial<RankedFinding> = {}): RankedFinding => ({
  id: 'f1', family: 'technical-text', route: '/orders/12', message: 'label "null" shown', level: 'E0', evidence: [],
  firstDeviceId: 'dev-a', firstPathKey: 'p1', ...over,
});
const sig = (source: any, extra: object = {}): LadderEvidence => ({kind: 'signal', source, ...extra});
const replay = (runs = 3, reproduced = 3, modelCalls = 0): LadderEvidence => ({kind: 'clean-room-replay', runs, reproduced, modelCalls});

test('X4.1 ladder: each rung needs its own evidence and every rung below it', () => {
  let f = base();
  assert.equal(levelFor(f), 'E0');
  f = promote(f, sig('check')).finding;
  assert.equal(f.level, 'E0');
  // Same source twice is not two independent signals.
  f = promote(f, sig('check')).finding;
  assert.equal(f.level, 'E0');
  const p1 = promote(f, sig('backend-log'));
  assert.equal(p1.to, 'E1');
  assert.equal(p1.promoted, true);
  assert.match(p1.next!.needs, /clean-room replay/);
  f = p1.finding;
  f = promote(f, replay()).finding;
  assert.equal(f.level, 'E2');
  f = promote(f, [{kind: 'second-device', deviceId: 'dev-b'}, {kind: 'shrunk', fromSteps: 14, toSteps: 4, stillReproduces: true}, {kind: 'clustered', clusterKey: 'c1:0123456789abcdef'}]).finding;
  assert.equal(f.level, 'E3');
  f = promote(f, {kind: 'root-cause', citation: 'lib/orders/view.dart:88', verified: true, verifiedBy: 'test'}).finding;
  assert.equal(f.level, 'E4');
  f = promote(f, {kind: 'developer', verdict: 'fixed', actor: 'dev@example.invalid'}).finding;
  assert.equal(f.level, 'E5');
});

test('X4.1 ladder never skips a rung: developer acceptance at E1 stays E1; E3 evidence without the E2 replay stays E1', () => {
  let f = promote(base(), [sig('check'), sig('route-log')]).finding;
  assert.equal(f.level, 'E1');
  const accepted = promote(f, {kind: 'developer', verdict: 'accepted', actor: 'dev'});
  assert.equal(accepted.to, 'E1');
  assert.equal(accepted.promoted, false);
  f = promote(accepted.finding, [{kind: 'second-device', deviceId: 'dev-b'}, {kind: 'shrunk', fromSteps: 5, toSteps: 2, stillReproduces: true}, {kind: 'clustered', clusterKey: 'c1:00000000000000aa'},
    {kind: 'root-cause', citation: 'a.dart:1', verified: true, verifiedBy: 'developer'}]).finding;
  assert.equal(f.level, 'E1', 'no clean-room replay: E2..E5 all blocked');
  // Once the missing rung arrives, the recorded evidence above it counts.
  assert.equal(promote(f, replay()).to, 'E5');
});

test('X4.1 model output alone never raises a level', () => {
  let f = promote(base(), sig('check')).finding;
  const viaModel = promote(f, [sig('model'), sig('backend-log', {byModel: true}), {kind: 'model-opinion', note: 'looks real'}]);
  assert.equal(viaModel.to, 'E0');
  f = promote(f, sig('backend-log')).finding;
  assert.equal(f.level, 'E1');
  // A replay that called a model does not count for E2; neither does a flaky 2-of-3 replay.
  assert.equal(promote(f, replay(3, 3, 1)).to, 'E1');
  assert.equal(promote(f, replay(3, 2, 0)).to, 'E1');
  assert.equal(promote(f, {...replay(), byModel: true}).to, 'E1');
  f = promote(f, [replay(), {kind: 'second-path', pathKey: 'p2'}, {kind: 'shrunk', fromSteps: 6, toSteps: 3, stillReproduces: true}, {kind: 'clustered', clusterKey: 'c1:00000000000000bb'}]).finding;
  assert.equal(f.level, 'E3');
  // A root cause verified by a model, or cited but not verified, is not E4.
  assert.equal(promote(f, {kind: 'root-cause', citation: 'x.dart:9', verified: true, verifiedBy: 'model'}).to, 'E3');
  assert.equal(promote(f, {kind: 'root-cause', citation: 'x.dart:9', verified: false, verifiedBy: 'test'}).to, 'E3');
  assert.equal(promote(f, {kind: 'root-cause', citation: 'x.dart:9', verified: true, verifiedBy: 'test', byModel: true}).to, 'E3');
  // A stored level higher than the evidence supports is corrected down.
  const inflated = promote({...base(), level: 'E4'}, []);
  assert.equal(inflated.to, 'E0');
  assert.equal(inflated.promoted, false);
});

test('X4.1 "second device" needs two named distinct devices; an unnamed first device never counts', () => {
  const e3 = (f: RankedFinding, ev: LadderEvidence) => promote(f, [sig('check'), sig('backend-log'), replay(), ev,
    {kind: 'shrunk', fromSteps: 4, toSteps: 2, stillReproduces: true}, {kind: 'clustered', clusterKey: 'c1:00000000000000cc'}]).to;
  assert.equal(e3(base(), {kind: 'second-device', deviceId: 'dev-a'}), 'E2', 'same device again');
  assert.equal(e3(base(), {kind: 'second-device', deviceId: 'dev-b'}), 'E3');
  assert.equal(e3(base({firstDeviceId: undefined, firstPathKey: undefined}), {kind: 'second-device', deviceId: 'dev-b'}), 'E2');
  // A shrink that no longer reproduces is not a shrink.
  assert.equal(promote(base(), [sig('check'), sig('backend-log'), replay(), {kind: 'second-device', deviceId: 'dev-b'},
    {kind: 'shrunk', fromSteps: 4, toSteps: 2, stillReproduces: false}, {kind: 'clustered', clusterKey: 'c1:00000000000000cc'}]).to, 'E2');
});

test('X4.1 developer dismissal is reported, not a level change', () => {
  const p = promote(promote(base(), [sig('check'), sig('backend-log'), replay()]).finding, {kind: 'developer', verdict: 'dismissed', actor: 'dev'});
  assert.equal(p.to, 'E2');
  assert.equal(p.dismissed, true);
});

test('X4.1 cluster key: one key per root cause across ids, numbers and line numbers; distinct causes stay distinct', () => {
  const a = clusterKey({family: 'ui-backend', route: '/orders/12?tab=1', message: 'GET /api/orders/12 500 after 1532 ms', topFrame: '#0 OrderView.build (package:app/orders/view.dart:88:12)'});
  const b = clusterKey({family: 'ui-backend', route: '/orders/99', message: 'GET /api/orders/99 503 after 20 ms', topFrame: '#0 OrderView.build (package:app/orders/view.dart:91:3)'});
  assert.equal(a, b);
  assert.match(a, /^c1:[0-9a-f]{16}$/);
  assert.notEqual(a, clusterKey({family: 'ui-backend', route: '/orders/12', message: 'GET /api/orders/12 404 after 9 ms', topFrame: '#0 OrderView.build (package:app/orders/view.dart:88:12)'}), '5xx vs 4xx');
  assert.notEqual(a, clusterKey({family: 'technical-text', route: '/orders/12', message: 'GET /api/orders/12 500 after 1532 ms', topFrame: '#0 OrderView.build (package:app/orders/view.dart:88:12)'}), 'family');
  assert.notEqual(a, clusterKey({family: 'ui-backend', route: '/cart', message: 'GET /api/orders/12 500 after 1532 ms', topFrame: '#0 OrderView.build (package:app/orders/view.dart:88:12)'}), 'route');
  assert.notEqual(a, clusterKey({family: 'ui-backend', route: '/orders/12', message: 'GET /api/orders/12 500 after 1532 ms', topFrame: '#0 CartView.build (package:app/cart/view.dart:88:12)'}), 'top frame');
  // Type names are part of the root cause.
  assert.notEqual(normalizeClusterMessage("type 'Null' is not a subtype of type 'String'"), normalizeClusterMessage("type 'Null' is not a subtype of type 'int'"));
  assert.equal(normalizeClusterMessage('Cart shows 3 items, API has 4'), normalizeClusterMessage('Cart shows १२ items, API has 13'));
  assert.equal(routeShape('/user/0b3f6a1e-2c4d-4e5f-8a9b-0c1d2e3f4a5b/posts/77/'), '/user/:id/posts/:id');
  assert.equal(routeShape(null), '/unknown');
  assert.equal(normalizeTopFrame('at Foo.bar (package:app/x.dart:12:5)'), 'foo.bar package:app/x.dart');
  assert.equal(clusterSignature({family: 'X', route: '/a/1', message: 'm 1'}), 'x|/a/:id|m <n>|');
});

test('X4.1 rank score = severity x evidence weight x reach x novelty; monotone in each factor', () => {
  const s = rankScore({severity: 'high', level: 'E2'});
  assert.equal(s, 4);
  assert.ok(rankScore({severity: 'critical', level: 'E2'}) > s);
  assert.ok(rankScore({severity: 'high', level: 'E3'}) > s);
  assert.ok(rankScore({severity: 'high', level: 'E1'}) < s);
  assert.ok(rankScore({severity: 'high', level: 'E2', routes: 4}) > s);
  assert.ok(rankScore({severity: 'high', level: 'E2', devices: 2}) > s);
  assert.ok(rankScore({severity: 'high', level: 'E2', users: 8}) > rankScore({severity: 'high', level: 'E2', users: 2}));
  assert.ok(rankScore({severity: 'high', level: 'E2', priorRuns: 3}) < s);
  assert.equal(rankScore({severity: 'high', level: 'E2', priorRuns: 3, regression: true}), s);
  assert.equal(reach({}), 1);
  assert.equal(reach({routes: 2, devices: 2, users: 2}), 8);
  assert.equal(novelty({priorRuns: 100}), 0.25);
  assert.equal(rankScore({severity: 'P1', level: 'E2'}), rankScore({severity: 'high', level: 'E2'}));
});

const inc = (over: Partial<RankedIncident>): RankedIncident => ({
  id: 'i', title: 'Orders list shows "No orders" while API returned 3', family: 'ui-backend', route: '/orders', severity: 'high', evidenceLevel: 'E2', ...over,
});

test('X4.1 board: one card per cluster at E2+, lower levels stay searchable, dismissed never shows, card carries all parts', () => {
  const incidents: RankedIncident[] = [
    inc({id: 'i1', route: '/orders/1', deviceId: 'dev-a', steps: ['Open Orders'], filmstrip: ['f/1.png', 'f/2.png'], apiExchangeRef: 'api/i1.json', replayRef: 'replay/i1.yaml', replay: {runs: 3, reproduced: 3}, rankScore: 4}),
    inc({id: 'i2', route: '/orders/2', deviceId: 'dev-b', evidenceLevel: 'E1', rankScore: 0.8}),
    inc({id: 'i3', title: 'Raw exception text', family: 'technical-text', route: '/profile', message: 'FormatException', evidenceLevel: 'E1', severity: 'medium'}),
    inc({id: 'i4', title: 'Spinner never ends', family: 'network-faults', route: '/feed', message: 'spinner 30s', evidenceLevel: 'E3', severity: 'medium', replay: {runs: 3, reproduced: 2}}),
    inc({id: 'i5', title: 'Dismissed thing', family: 'accessibility', route: '/x', evidenceLevel: 'E4', status: 'dismissed'}),
    inc({id: 'i6', title: 'Old pre-W10 incident', family: 'http-5xx', route: '/y', evidenceLevel: null}),
  ];
  // i1 and i2 share a cluster (same family, route shape and message).
  const {cards, searchable} = boardPartition(incidents);
  assert.equal(cards.length, 2);
  const orders = cards.find(c => c.family === 'ui-backend')!;
  assert.deepEqual(orders.incidentIds, ['i1', 'i2']);
  assert.equal(orders.representativeId, 'i1');
  assert.deepEqual(orders.routes, ['/orders/:id']);
  assert.deepEqual(orders.devices, ['dev-a', 'dev-b']);
  assert.deepEqual(orders.filmstrip, ['f/1.png', 'f/2.png']);
  assert.equal(orders.apiExchangeRef, 'api/i1.json');
  assert.equal(orders.replayRef, 'replay/i1.yaml');
  assert.equal(orders.replays3of3, true);
  assert.deepEqual(orders.missing, []);
  const spinner = cards.find(c => c.family === 'network-faults')!;
  assert.equal(spinner.replays3of3, false);
  assert.deepEqual(spinner.missing, ['steps', 'filmstrip', 'apiExchange', 'replay']);
  assert.ok(orders.rankScore > spinner.rankScore, 'high x 2 devices outranks medium x 1');
  assert.deepEqual(searchable.map(i => i.id), ['i3', 'i5', 'i6']);
  assert.deepEqual(searchBelowBoard(incidents, 'raw exception').map(i => i.id), ['i3']);
  assert.equal(boardCards(incidents).length, 2);
  // Stored cluster ids win over derived keys.
  assert.equal(boardCards([inc({id: 'a', clusterId: 'K'}), inc({id: 'b', clusterId: 'K', route: '/other', family: 'z'})]).length, 1);
});

test('X4.1 incident rows: pre-W10 rows (NULL level) keep their meaning and never make a card', () => {
  const old = rankedIncidentFromRow({id: 'o', title: 'old', defect_class: 'http-5xx', location: 'GET /a', severity: 'P1', status: 'detected', details: {probe: {}}});
  assert.equal(old.evidenceLevel, null);
  assert.equal(old.rankScore, null);
  assert.equal(boardCards([old]).length, 0);
  const ranked = rankedIncidentFromRow({id: 'n', title: 'new', defect_class: 'ui-backend', location: '/orders', severity: 'P1', status: 'detected', cluster_id: 'c', evidence_level: 2, rank_score: '4.5',
    details: {card: {steps: ['a'], filmstrip: ['f1'], apiExchangeRef: 'api', replayRef: 'r', replay: {runs: 3, reproduced: 3}}}});
  assert.equal(ranked.evidenceLevel, 'E2');
  assert.equal(ranked.rankScore, 4.5);
  assert.equal(boardCards([ranked])[0].replays3of3, true);
  assert.equal(rankedIncidentFromRow({id: 'z', title: 't', evidence_level: 9}).evidenceLevel, null);
});

test('X4.1 migration is forward-only, additive and adds nullable incident columns without backfill', () => {
  const m = loadMigrations().find(x => x.name === 'w10_finding_clusters');
  assert.ok(m, 'w10_finding_clusters migration present');
  const sql = m.sql;
  assert.match(sql, /CREATE TABLE IF NOT EXISTS finding_clusters/);
  for (const col of ['cluster_id uuid', 'evidence_level smallint', 'rank_score double precision']) assert.match(sql, new RegExp(`ALTER TABLE incidents ADD COLUMN IF NOT EXISTS ${col}`));
  assert.doesNotMatch(sql, /\bUPDATE\s+incidents\b/i, 'no backfill of existing rows');
  assert.doesNotMatch(sql, /\b(DROP\s+(TABLE|COLUMN)|NOT NULL DEFAULT[^,\n]*\n?\s*ON incidents)/i);
  for (const line of sql.split('\n').filter(l => /ALTER TABLE incidents ADD COLUMN/.test(l))) assert.doesNotMatch(line, /NOT NULL|DEFAULT/, line);
  assert.ok(fs.existsSync(path.join('apps/coordinator/src/db/migrations', `${String(m.version).padStart(4, '0')}_w10_finding_clusters.sql`)));
});

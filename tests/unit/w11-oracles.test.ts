import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RateLimiter, authzSeverity, bflaVerdict, bolaVerdict, chainProblems, controlVerdict, doubleSpendProblems, forgedActionAccepted,
  leakedFrames, objectUnchanged, reconcileTotal, reconcileWallet, redact, sessionVerdict, toAssertions, totalValue, type LedgerRow,
} from '../../packages/worker/src/engines/api/oracles/matching.ts';
import {fillPath, parseOperations} from '../../packages/worker/src/engines/api/oracles/authz.ts';

test('BOLA: 2xx on a foreign object fails, refusals pass, odd answers stay inconclusive', () => {
  assert.equal(bolaVerdict(200), 'fail');
  assert.equal(bolaVerdict(204), 'fail');
  for (const s of [401, 403, 404]) assert.equal(bolaVerdict(s), 'pass');
  for (const s of [0, 400, 500]) assert.equal(bolaVerdict(s), 'inconclusive');
});

test('BFLA: reaching validation on an admin-only route is a failure, on other routes it is inconclusive', () => {
  assert.equal(bflaVerdict(403), 'pass');
  assert.equal(bflaVerdict(201), 'fail');
  assert.equal(bflaVerdict(400, {strictAdmin: true}), 'fail');
  assert.equal(bflaVerdict(400), 'inconclusive');
  assert.equal(bflaVerdict(404, {strictAdmin: true}), 'pass');
  assert.equal(controlVerdict(403), 'fail');
  assert.equal(controlVerdict(400), 'pass');
  assert.equal(authzSeverity('bfla-admin'), 'P0');
  assert.equal(authzSeverity('bola-read'), 'P2');
});

test('objectUnchanged ignores key order but sees any change', () => {
  assert.equal(objectUnchanged({a: 1, b: {c: [1, 2]}}, {b: {c: [1, 2]}, a: 1}), true);
  assert.equal(objectUnchanged({a: 1}, {a: 2}), false);
});

const row = (id: number, rupins: number, diamonds: number, rAfter: number, dAfter: number): LedgerRow =>
  ({id, transaction_type: 'diamond_conversion', rupins_used: rupins, diamonds_used: diamonds, rupins_balance_after: rAfter, diamonds_balance_after: dAfter});

test('wallet reconciliation: clean exchanges reconcile', () => {
  const rows = [row(1, 10, 100, 990, 1100), row(2, 10, 100, 980, 1200)];
  const r = reconcileWallet({rupins: 1000, diamonds: 1000}, {rupins: 980, diamonds: 1200}, rows);
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
});

test('wallet reconciliation: planted defects are caught (missing debit, free credit, stale ledger, negative, unknown type)', () => {
  const rows = [row(1, 10, 100, 990, 1100)];
  assert.ok(reconcileWallet({rupins: 1000, diamonds: 1000}, {rupins: 1000, diamonds: 1100}, rows).problems.some(p => p.includes('rupins')), 'debit missing');
  assert.ok(reconcileWallet({rupins: 1000, diamonds: 1000}, {rupins: 990, diamonds: 1200}, rows).problems.some(p => p.includes('diamonds')), 'free credit');
  assert.ok(reconcileWallet({rupins: 1000, diamonds: 1000}, {rupins: 990, diamonds: 1100}, [row(1, 10, 100, 500, 1100)]).problems.some(p => p.includes('rupins_balance_after')), 'stale snapshot');
  assert.ok(reconcileWallet({rupins: 5, diamonds: 0}, {rupins: -5, diamonds: 100}, [row(1, 10, 100, -5, 100)]).problems.includes('negative balance'));
  assert.ok(reconcileWallet({rupins: 5, diamonds: 0}, {rupins: 5, diamonds: 0}, [{id: 9, transaction_type: 'gift'}]).problems[0].includes('uninterpreted'));
});

test('ledger chain and cross-account totals', () => {
  assert.deepEqual(chainProblems([row(1, 10, 100, 990, 1100), row(2, 10, 100, 980, 1200)]), []);
  assert.equal(chainProblems([row(1, 10, 100, 990, 1100), row(2, 10, 100, 970, 1200)]).length, 1, 'broken rupin chain');
  assert.deepEqual(reconcileTotal([{diamonds: 10, rupins: 5}, {diamonds: 0, rupins: 0}], [{diamonds: 4, rupins: 5}, {diamonds: 6, rupins: 0}]), []);
  assert.equal(reconcileTotal([{diamonds: 10, rupins: 0}], [{diamonds: 11, rupins: 0}]).length, 1, 'diamonds appeared from nowhere');
  const rate = {rupins: 1, diamonds: 10};
  assert.equal(totalValue([{rupins: 1000, diamonds: 0}], rate), totalValue([{rupins: 990, diamonds: 100}], rate), 'exchange conserves value');
  assert.notEqual(totalValue([{rupins: 1000, diamonds: 0}], rate), totalValue([{rupins: 990, diamonds: 150}], rate));
});

test('double spend: clean, duplicated idempotency key, overspend, lost update, ledger mismatch', () => {
  const ok = {attempts: 5, amount: 6000, startRupins: 10000, idempotent: false};
  assert.deepEqual(doubleSpendProblems({...ok, successes: 1, endRupins: 4000, ledgerRows: 1}), []);
  assert.ok(doubleSpendProblems({...ok, successes: 2, endRupins: -2000, ledgerRows: 2}).length >= 2, 'two spends of a one-spend balance');
  assert.deepEqual(doubleSpendProblems({attempts: 5, amount: 10, startRupins: 1000, idempotent: true, successes: 5, endRupins: 990, ledgerRows: 1}), [], 'replays of one key may answer 2xx again');
  assert.ok(doubleSpendProblems({attempts: 5, amount: 10, startRupins: 1000, idempotent: true, successes: 5, endRupins: 950, ledgerRows: 5}).length > 0, 'key applied five times');
  assert.ok(doubleSpendProblems({attempts: 5, amount: 10, startRupins: 1000, idempotent: true, successes: 1, endRupins: 950, ledgerRows: 5}).length > 0, 'key ignored: five debits');
  assert.ok(doubleSpendProblems({attempts: 5, amount: 10, startRupins: 1000, idempotent: false, successes: 5, endRupins: 960, ledgerRows: 4}).length > 0, 'lost update');
  assert.deepEqual(doubleSpendProblems({attempts: 5, amount: 10, startRupins: 1000, idempotent: false, successes: 5, endRupins: 950, ledgerRows: 5}), []);
});

test('session verdicts: every lifecycle step must be refused', () => {
  assert.equal(sessionVerdict('access-after-logout', 200), 'fail');
  assert.equal(sessionVerdict('access-after-logout', 401), 'pass');
  assert.equal(sessionVerdict('foreign-refresh-logout', 400), 'pass');
  assert.equal(sessionVerdict('garbage-token', 502), 'inconclusive');
});

test('websocket: leaks, forged actions', () => {
  const frames = [{type: 'presence'}, {type: 'chat.message', text: 'abc TA-MARK def'}];
  assert.equal(leakedFrames(frames, 'TA-MARK').length, 1);
  assert.equal(leakedFrames([{type: 'presence'}], 'TA-MARK').length, 0);
  assert.equal(forgedActionAccepted({type: 'edit_confirmation', status: 'success'}), 'fail');
  assert.equal(forgedActionAccepted({type: 'edit_confirmation', status: 'error', error: 'not yours'}), 'pass');
  assert.equal(forgedActionAccepted(undefined), 'inconclusive');
  assert.equal(forgedActionAccepted({type: 'delete_confirmation', status: 'success', for_everyone: false}), 'pass', 'delete-for-me is not tampering');
  assert.equal(forgedActionAccepted({type: 'delete_confirmation', status: 'success', for_everyone: true}), 'fail');
});

test('redaction removes tokens, passwords, e-mail addresses and known secrets', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjoxfQ.abcdEFGH1234';
  const out = redact(`Authorization: Bearer ${jwt} {"password":"hunter22","refresh":"${jwt}"} a.b@c.org ?token=${jwt}&x=1 pw=Sup3rSecret`, ['Sup3rSecret']);
  for (const leak of [jwt, 'hunter22', 'a.b@c.org', 'Sup3rSecret']) assert.ok(!out.includes(leak), `leaked ${leak}`);
  assert.ok(out.includes('<redacted>'));
});

test('rate limiter holds the request rate under the cap', () => {
  const rl = new RateLimiter(3);
  assert.deepEqual([0, 100, 200].map(t => rl.delayFor(t)), [0, 0, 0]);
  assert.equal(rl.delayFor(300), 59_700, 'fourth request waits for the first to leave the window');
  assert.equal(new RateLimiter(2).delayFor(0), 0);
});

test('schema parsing: placeholders, security and admin detection', () => {
  const yaml = `
security: []
paths:
  /api/v1/administrator/thing/{id}/:
    delete:
      security: [{jwt: []}]
      parameters: [{name: id, in: path, schema: {type: integer}}]
  /api/v1/public/{u}/:
    post:
      security: []
      parameters: [{name: u, in: path, schema: {type: string, format: uuid}}]
  /health:
    get: {}
`;
  const ops = parseOperations(yaml);
  assert.equal(ops.length, 2, 'only /api/v1 paths');
  const del = ops.find(o => o.method === 'DELETE')!;
  assert.equal(del.admin, true);
  assert.equal(del.secured, true);
  assert.equal(fillPath(del), '/api/v1/administrator/thing/999999999/');
  const pub = ops.find(o => o.method === 'POST')!;
  assert.equal(pub.secured, false);
  assert.equal(fillPath(pub), '/api/v1/public/00000000-0000-0000-0000-000000000000/');
});

test('findings become valid coordinator assertions; passes become passed assertions', () => {
  const finding = {oracle: 'authz' as const, location: 'PATCH /api/v1/x/{id}', actor: 'user2->user1-object', defectClass: 'bola-write', severity: 'P1' as const, title: 'x', evidence: [], confidence: 'high' as const};
  const a = toAssertions([finding], [
    {oracle: 'authz', location: finding.location, actor: finding.actor, defectClass: 'bola-write', verdict: 'fail'},
    {oracle: 'authz', location: 'GET /y', actor: 'user2', defectClass: 'bola-read', verdict: 'pass'},
    {oracle: 'authz', location: 'GET /z', actor: 'user2', defectClass: 'bola-read', verdict: 'inconclusive'},
  ]);
  assert.deepEqual(a.map(x => x.status), ['failed', 'passed', 'blocked']);
  assert.equal(a[0].probe.surface, 'api');
});

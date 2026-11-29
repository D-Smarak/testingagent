import test from 'node:test';
import assert from 'node:assert/strict';
import {acquireAllLeases, orderLeaseRequests, leaseGrantable} from '../../apps/coordinator/src/services/leases.ts';

/**
 * W10 X5.2: sorted, all-or-nothing multi-resource acquisition (apps/coordinator/src/services/leases.ts).
 * A tiny in-memory stand-in for the three statements the lease path issues (advisory lock, live-holder read, insert)
 * plus the fenced release, so the order and the release-on-failure are observable without a database.
 */
type Row = {name: string; job_id: string; fence: string; lease_mode: 'shared' | 'exclusive'; holder_key: string};
function fakeClient(rows: Row[] = []) {
  const locks: string[] = [];
  const statements: string[] = [];
  const c = {
    rows,
    locks,
    statements,
    async query(sql: string, params: any[] = []) {
      statements.push(sql.split(/\s+/).slice(0, 3).join(' '));
      if (sql.includes('pg_advisory_xact_lock')) { locks.push(params[0]); return {rows: [], rowCount: 1}; }
      if (sql.startsWith('SELECT lease_mode')) return {rows: rows.filter(r => r.name === params[0]).map(r => ({mode: r.lease_mode, holder: r.holder_key})), rowCount: 0};
      if (sql.startsWith('INSERT INTO resource_leases')) {
        const [name, job_id, fence, lease_mode, holder_key] = params;
        if (lease_mode === 'exclusive' && rows.some(r => r.name === name && r.lease_mode === 'exclusive')) return {rows: [], rowCount: 0};
        rows.push({name, job_id, fence, lease_mode, holder_key});
        return {rows: [{name}], rowCount: 1};
      }
      if (sql.startsWith('DELETE FROM resource_leases WHERE job_id=$1 AND fence=$2')) {
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i--) if (rows[i].job_id === params[0] && rows[i].fence === params[1]) rows.splice(i, 1);
        return {rows: [], rowCount: before - rows.length};
      }
      throw Error('unexpected statement ' + sql);
    },
  };
  return c;
}

const J1 = '11111111-1111-4111-8111-111111111111', F1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const J2 = '22222222-2222-4222-8222-222222222222', F2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

test('X5.2 lease order: duplicates merge (exclusive wins) and names sort into one global order', () => {
  assert.deepEqual(orderLeaseRequests([
    {name: 'device:R9', mode: 'exclusive'},
    {name: 'account:local.userB', mode: 'exclusive'},
    {name: 'device:R1', mode: 'exclusive'},
    {name: 'fixture:feed', mode: 'shared'},
    {name: 'fixture:feed', mode: 'exclusive'},
    {name: 'account:local.userA', mode: 'shared'},
  ]), [
    {name: 'account:local.userA', mode: 'shared'},
    {name: 'account:local.userB', mode: 'exclusive'},
    {name: 'device:R1', mode: 'exclusive'},
    {name: 'device:R9', mode: 'exclusive'},
    {name: 'fixture:feed', mode: 'exclusive'},
  ]);
  // The same set in any input order yields the same order (the property the deadlock argument needs).
  const a = orderLeaseRequests([{name: 'device:b', mode: 'exclusive'}, {name: 'device:a', mode: 'exclusive'}]).map(r => r.name);
  const b = orderLeaseRequests([{name: 'device:a', mode: 'exclusive'}, {name: 'device:b', mode: 'exclusive'}]).map(r => r.name);
  assert.deepEqual(a, b);
});

test('X5.2 acquireAllLeases takes every lock in sorted order and writes one fenced row per resource', async () => {
  const c = fakeClient();
  const r = await acquireAllLeases(c as any, [{name: 'device:R2', mode: 'exclusive'}, {name: 'device:R1', mode: 'exclusive'}, {name: 'account:local.userA', mode: 'exclusive'}], J1, F1, "interval '90 seconds'");
  assert.deepEqual(r, {ok: true, names: ['account:local.userA', 'device:R1', 'device:R2']});
  assert.deepEqual(c.locks, ['account:local.userA', 'device:R1', 'device:R2']);
  assert.equal(c.rows.length, 3);
  assert.ok(c.rows.every(row => row.job_id === J1 && row.fence === F1));
});

test('X5.2 a conflict on the last device releases every row already written (no partial hold)', async () => {
  const held: Row = {name: 'device:R3', job_id: J2, fence: F2, lease_mode: 'exclusive', holder_key: `${J2}:${F2}`};
  const c = fakeClient([held]);
  const r = await acquireAllLeases(c as any, ['device:R1', 'device:R2', 'device:R3'].map(name => ({name, mode: 'exclusive' as const})), J1, F1, "interval '90 seconds'");
  assert.deepEqual(r, {ok: false, failed: 'device:R3', reason: 'conflict'});
  assert.deepEqual(c.rows, [held], 'only the other job keeps its row');
  assert.ok(c.statements.some(s => s.startsWith('DELETE FROM resource_leases')));
});

test('X5.2 a failed precheck (device not owned or stale) stops before the lease and releases earlier rows', async () => {
  const c = fakeClient();
  const r = await acquireAllLeases(c as any, ['device:A', 'device:B'].map(name => ({name, mode: 'exclusive' as const})), J1, F1, "interval '90 seconds'", async name => name !== 'device:B');
  assert.deepEqual(r, {ok: false, failed: 'device:B', reason: 'precheck'});
  assert.deepEqual(c.rows, []);
  assert.deepEqual(c.locks, ['device:A'], 'the failing device is never locked');
});

test('X5.2 a failure on the first resource writes nothing and issues no delete', async () => {
  const c = fakeClient([{name: 'device:A', job_id: J2, fence: F2, lease_mode: 'exclusive', holder_key: `${J2}:${F2}`}]);
  const r = await acquireAllLeases(c as any, [{name: 'device:A', mode: 'exclusive'}, {name: 'device:B', mode: 'exclusive'}], J1, F1, "interval '90 seconds'");
  assert.equal(r.ok, false);
  assert.ok(!c.statements.some(s => s.startsWith('DELETE')));
  assert.equal(c.rows.length, 1);
});

test('X5.2 invalid names are refused before any lock is taken', async () => {
  const c = fakeClient();
  await assert.rejects(acquireAllLeases(c as any, [{name: 'device:ok', mode: 'exclusive'}, {name: 'printer:x', mode: 'exclusive'}], J1, F1, "interval '90 seconds'"), /Invalid resource lease name/);
  assert.deepEqual(c.locks, []);
});

test('X5.2 the single-resource grant rule is unchanged (shared with shared, exclusive alone, own holder ignored)', () => {
  assert.equal(leaseGrantable('exclusive', [], 'h'), true);
  assert.equal(leaseGrantable('exclusive', [{mode: 'shared', holder: 'x'}], 'h'), false);
  assert.equal(leaseGrantable('shared', [{mode: 'shared', holder: 'x'}], 'h'), true);
  assert.equal(leaseGrantable('exclusive', [{mode: 'exclusive', holder: 'h'}], 'h'), true);
});

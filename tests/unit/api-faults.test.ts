import assert from 'node:assert/strict';
import test from 'node:test';
import {FAULT_CLASSES, TEST_TYPES, apiFaultsSchema, countsFor} from '../../packages/contracts/src/index.ts';
import {internalsIn, runBackup, runChaos, runNetwork, type FaultRun, type Seen, type WorkRun} from '../../packages/worker/src/engines/api/faults.ts';
import type {WeakAnswer} from '../../packages/worker/src/engines/web/pages.ts';

const failures = (r: FaultRun) => r.verdicts.filter(v => v.status === 'failed').map(v => v.defectClass);
const blocked = (r: FaultRun) => r.verdicts.filter(v => v.status === 'blocked').map(v => v.defectClass);
const found = new Set<string>();
const expectOnly = (r: FaultRun, classes: string[]) => { assert.deepEqual(failures(r), classes, JSON.stringify(r.verdicts)); classes.forEach(c => found.add(c)); };

const chaos = apiFaultsSchema.parse({chaos: {maxAnswerMs: 500, recoverySeconds: 2, faults: [{service: 'store', work: ['order-kept'],
  reads: [{path: '/menu', during: 'works'}, {path: '/orders', during: 'refuses'}, {path: '/ready', during: 'reports'}]}]}}).chaos!;
/** An app that loses its store. `flaw` is what it does wrong. */
function shop(flaw = '') {
  let down = false, back = true;
  const faults: string[] = [], ok: Seen = {status: 200, ms: 5, text: '{}'}, sorry: Seen = {status: 503, ms: 5, text: 'Please try again in a moment'};
  const work: WorkRun = async (_id, before) => {
    await before('given'); await before('when');
    if (flaw === 'refuses-work') return {result: 'broken', reason: 'answered 503', steps: [{phase: 'when', request: 'POST /orders', status: 503}]};
    await before('then');
    return flaw === 'loses-work' ? {result: 'broken', reason: 'the order is gone', steps: [{phase: 'then', request: 'GET /orders', status: 200}]} : {result: 'met', steps: []};
  };
  return {
    faults, work, pollMs: 50,
    control: async (_: string, args: any = {}) => { faults.push(args.mode); if (args.mode === 'off') { down = false; back = flaw !== 'stays-broken'; } else down = true; },
    read: async ({path}: {path: string}): Promise<Seen> => {
      if (!down) return back || path === '/menu' ? ok : sorry;
      if (path === '/menu') return flaw === 'needs-it' ? sorry : ok;
      if (flaw === 'hangs' && path === '/orders') return {status: 0, ms: 5500, text: ''};
      if (flaw === 'leaks' && path === '/orders') return {...sorry, status: 500, text: 'SQLSTATE[08006] could not connect to server'};
      return path === '/ready' && flaw === 'says-fine' ? ok : sorry;
    },
  };
}

test('an outage: each planted fault is found, and only that one', async () => {
  for (const [flaw, classes] of [['', []], ['needs-it', ['no-graceful-degradation']], ['hangs', ['hangs-in-outage']], ['leaks', ['internals-shown-in-outage']],
    ['says-fine', ['outage-not-reported']], ['loses-work', ['work-lost-in-outage']]] as const) {
    const app = shop(flaw);
    expectOnly(await runChaos(chaos, app), [...classes]);
    assert.equal(app.faults.at(-1), 'off');
  }
  expectOnly(await runChaos({...chaos, faults: [{...chaos.faults[0]!, reads: [chaos.faults[0]!.reads[1]!]}]}, shop('stays-broken')), ['no-recovery-after-outage']);
});

test('an outage: refused work has no verdict, and a fault never outlives the test', async () => {
  assert.deepEqual(blocked(await runChaos(chaos, shop('refuses-work'))), ['work-lost-in-outage']);
  const app = shop(), read = app.read;
  let asked = 0;
  await assert.rejects(runChaos(chaos, {...app, read: async r => { if (++asked === 5) throw Error('the tester broke'); return read(r); }}), /tester broke/);
  assert.deepEqual(app.faults, ['stopped', 'off']);
});

test('internals are recognised, normal refusals are not', () => {
  assert.ok(internalsIn('SQLSTATE[08006] [7] connection to server failed'));
  assert.ok(internalsIn('#0 /app/vendor/x/Connection.php(412)'));
  assert.equal(internalsIn('We cannot reach the books right now. Please try again in a moment.'), undefined);
});

const backup = apiFaultsSchema.parse({backup: {state: true, usable: [{path: '/login'}]}}).backup!;
function vault(flaw = '') {
  let data: Record<string, number> | undefined = {orders: 12, payments: 30}, saved: typeof data, clock = 0, usable = true;
  return {
    pollMs: 10, restartSeconds: 1,
    read: async (): Promise<Seen> => ({status: usable ? 200 : 500, ms: 1, text: ''}),
    control: async (action: string) => {
      if (action === 'state') { if (!data) throw Error('no data'); return flaw === 'moves' ? {...data, clock: ++clock} : {...data}; }
      if (action === 'backup') { if (flaw === 'no-backup') throw Error('disk full'); saved = {...data!}; return {bytes: 10}; }
      if (action === 'wipe') { if (flaw !== 'no-wipe') data = undefined; return {}; }
      if (flaw === 'no-restore') throw Error('role "app" does not exist');
      data = flaw === 'forgets' ? {orders: saved!.orders!} : {...saved!};
      usable = flaw !== 'locked-out';
    },
  };
}
test('a backup: each planted fault is found, and only that one', async () => {
  for (const [flaw, classes] of [['', []], ['no-backup', ['backup-failed']], ['no-restore', ['restore-failed']], ['forgets', ['restore-incomplete']], ['moves', []]] as const)
    expectOnly(await runBackup(backup, vault(flaw)), [...classes]);
});
test('a backup: data that was never lost, or changes by itself, proves nothing', async () => {
  assert.deepEqual(blocked(await runBackup(backup, vault('no-wipe'))), ['restore-incomplete', 'restore-incomplete']);
  assert.deepEqual(blocked(await runBackup(backup, vault('moves'))), ['restore-incomplete']);
});
test('a restored app that does not answer is found', async () => expectOnly(await runBackup(backup, vault('locked-out')), ['broken-after-restore']));

const network = apiFaultsSchema.parse({network: {actions: [{name: 'pay', page: '/orders/1', open: [{open: '/orders/1'}], press: {role: 'button', name: 'Pay'},
  call: {method: 'POST', path: '/pay'}, count: {path: '/payments', field: 'n'}, remembers: ['Paid']}]}}).network!;
function till(condition: string, answer: Partial<WeakAnswer>, done = 1) {
  let n = 4;
  return {
    clear: async () => {}, prepare: async () => ({}), json: async () => ({n}),
    weak: async (t: {condition: string}): Promise<WeakAnswer> => {
      const base: WeakAnswer = {at: '/orders/1', unusable: false, lost: [], told: 'No connection. Try again.', hidden: t.condition === 'offline' ? undefined : 200, retry: {pressed: true, status: 200}, remembered: true};
      const mine = t.condition === condition;
      n += mine ? done : 1;
      return mine ? {...base, ...answer} : base;
    },
  };
}
test('a bad connection: each planted fault is found, and only that one', async () => {
  const silent = {told: undefined}, cases: [string, Partial<WeakAnswer>, number, string[]][] = [
    ['', {}, 1, []], ['offline', {unusable: true, told: undefined}, 1, []],
    ['offline', {...silent, busy: 'Saving…'}, 1, ['stuck-when-offline']], ['offline', silent, 1, ['silent-when-offline']],
    ['offline', {...silent, claimed: 'Paid'}, 1, ['false-success-offline']], ['offline', {lost: ['field "Amount"']}, 1, ['input-lost-offline']],
    ['offline', {retry: {pressed: false}}, 0, ['no-recovery-online']],
    ['lost-answer', {...silent, busy: 'Saving…'}, 1, ['stuck-after-lost-answer']], ['lost-answer', silent, 1, ['silent-after-lost-answer']],
    ['lost-answer', {}, 2, ['done-twice']], ['lost-refresh', {remembered: false}, 1, ['forgotten-after-lost-answer']],
  ];
  for (const [condition, answer, done, classes] of cases) expectOnly(await runNetwork(network, till(condition, answer, done)), classes);
});
test('a bad connection: work that the server refused, and words nobody can classify, have no verdict', async () => {
  assert.deepEqual(blocked(await runNetwork(network, till('lost-answer', {hidden: 422}, 0))), ['stuck-after-lost-answer', 'silent-after-lost-answer', 'done-twice']);
  assert.deepEqual(blocked(await runNetwork(network, till('offline', {told: undefined, other: 'Bill kept here'}))), ['silent-when-offline']);
});

test('every class has a planted fault and counts for one test type', () => {
  for (const c of Object.values(FAULT_CLASSES).flat()) {
    assert.ok(found.has(c), `${c} has no planted fault`);
    assert.equal(TEST_TYPES.filter(t => t.runner?.engine === 'fault-injection' && countsFor(t.runner, c)).length, 1, c);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {LOAD_CLASSES, TEST_TYPES, apiLoadSchema, countsFor, type LoadSuite} from '../../packages/contracts/src/index.ts';
import {runLoad} from '../../packages/worker/src/engines/api/load.ts';

// The app's faults depend on real time, so the runs are few at once; together they take well under a minute.
const PLANTED: [suite: string, flaw: string, more: object, classes: string[]][] = [
  ['load', 'one-by-one', {}, ['slow-under-load']], ['load', 'rush', {}, ['errors-under-load']],
  ['stress', 'stays-broken', {}, ['no-recovery-after-overload']], ['stress', 'breaks', {}, ['errors-under-stress']],
  ['spike', 'rush', {}, ['errors-in-spike']], ['spike', 'stays-broken', {spike: {requests: 40, recoverySeconds: 2}}, ['slow-after-spike']],
  ['soak', 'leak', {}, ['memory-growth']], ['soak', 'tires', {}, ['slower-over-time']],
  ['capacity', 'slow-statement', {}, ['slow-query']], ['capacity', 'slow-repeats', {}, ['slow-query']], ['capacity', 'chatty', {}, ['many-queries']],
  ['capacity', 'one-by-one', {capacity: {users: 4, neededPerSecond: 200}}, ['below-needed-capacity']],
];

test('every class belongs to one test type and has a planted fault, but the one for errors over time', () => {
  const seen = new Set(PLANTED.flatMap(p => p[3]));
  assert.deepEqual(Object.values(LOAD_CLASSES).flat().filter(c => !seen.has(c)), ['errors-in-soak']);
  for (const c of Object.values(LOAD_CLASSES).flat()) assert.equal(TEST_TYPES.filter(t => t.runner?.engine === 'load' && countsFor(t.runner, c)).length, 1, c);
});

/** A small app in memory with one planted fault. Time is real. */
function app(flaw = '') {
  let open = 0, asked = 0, overloaded = false, line: Promise<unknown> = Promise.resolve();
  const statements = {calls: 0, ms: 0};
  return {
    send: async () => {
      const from = performance.now(), end = (status: number) => ({status, ms: Math.round(performance.now() - from)});
      open++; asked++;
      try {
        if (open > 20 && flaw === 'stays-broken') overloaded = true;
        if (overloaded || (open > 20 && (flaw === 'rush' || flaw === 'breaks'))) { await delay(5); return end(500); }
        if (flaw === 'one-by-one') await (line = line.then(() => delay(15)));
        else await delay(flaw === 'tires' ? Math.min(120, asked) : 3);
        statements.calls += flaw === 'chatty' ? 80 : flaw === 'slow-repeats' ? 30 : 2;
        statements.ms += flaw === 'slow-statement' ? 400 : flaw === 'slow-repeats' ? 300 : 2;
        return end(200);
      } finally { open--; }
    },
    measure: async () => ({entries: flaw === 'leak' ? 100 + asked : flaw === 'fills' ? 100 + Math.min(asked, 45) : 100 + (asked % 3), name: 'x'}),
    queries: async () => [{sql: 'select * from "events" where id = $1', ...statements}, {sql: 'select 1 from users', calls: 1, ms: 9000}],
  };
}
const spec = (more: object = {}) => apiLoadSchema.parse({operations: [{path: '/x', maxP95Ms: 200}], load: {users: 30, seconds: 2}, stress: {users: 60, stepSeconds: 1, recoverySeconds: 2},
  spike: {requests: 40, recoverySeconds: 2}, soak: {perSecond: 12, seconds: 10}, capacity: {users: 8}, ...more});
const failures = (r: Awaited<ReturnType<typeof runLoad>>) => r.verdicts.filter(v => v.status === 'failed').map(v => v.defectClass);

test('each planted fault is found, and only that one', {concurrency: 4}, async t => {
  await Promise.all(PLANTED.map(([suite, flaw, more, classes]) => t.test(`${suite}: ${flaw}`, async () =>
    assert.deepEqual(failures(await runLoad(spec(more), suite as LoadSuite, app(flaw))), classes))));
});

test('a healthy app passes every suite, also with a cache that fills up and then stops', {concurrency: 6}, async t => {
  await Promise.all(Object.keys(LOAD_CLASSES).map(suite => t.test(suite, async () => {
    const r = await runLoad(spec({capacity: {users: 8, neededPerSecond: 20}}), suite as LoadSuite, app('fills'));
    assert.deepEqual(failures(r), []);
    assert.deepEqual([...new Set(r.verdicts.map(v => v.defectClass))].sort(), [...LOAD_CLASSES[suite as LoadSuite]].sort(), 'every class has an answer');
  })));
});

test('no verdict without a real answer: a limit of the app, a refused read, a neighbour in trouble', async () => {
  let n = 0;
  const limited = await runLoad(spec({load: {users: 5, seconds: 2}}), 'load', {send: async () => (await delay(2), {status: n++ < 4 ? 200 : 429, ms: 2})});
  assert.deepEqual([...new Set(limited.verdicts.map(v => v.status))], ['blocked']);
  const refused = await runLoad(spec(), 'load', {send: async () => ({status: 403, ms: 1})});
  assert.ok(refused.verdicts.length && refused.verdicts.every(v => v.status === 'blocked'));
  let asked = 0;
  const stopped = await runLoad(spec(), 'load', {...app(), trouble: () => (++asked > 50 ? 'shop answers late' : undefined)});
  assert.equal(stopped.stopped, 'shop answers late');
  assert.equal(stopped.verdicts.length, 0);
});

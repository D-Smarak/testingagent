import assert from 'node:assert/strict';
import test from 'node:test';
import {LOAD_CLASSES, TEST_TYPES, countsFor} from '../../packages/contracts/src/index.ts';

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

import test from 'node:test';
import assert from 'node:assert/strict';
import {inLearnedOrder, learn, planTests, testRunRequestSchema, type EstimatedTest, type PastJob} from '../../packages/contracts/src/index.ts';
import {selectionOf} from '../../packages/cli/src/commands/test-runs.ts';

const targets = [{kind: 'web', id: 'shop', environment: 'local', routeSeeds: ['/cart']}, {kind: 'web', id: 'admin', environment: 'local', routeSeeds: ['/coupons']}, {kind: 'api', id: 'api', environment: 'local'}];
const plan = (seconds: Record<string, number> = {}): EstimatedTest[] =>
  planTests({environments: [{name: 'local', kind: 'local'}], targets, repos: 1, notApplicable: {webhook: 'none'}}, testRunRequestSchema.parse({project: 'p', select: {mode: 'next'}}))
    .map(i => ({...i, seconds: i.action === 'run' ? seconds[i.testType] ?? 30 : 0, secondsFrom: 'project', costUsd: 0}));
const job = (testType: string, targetId: string | null, ids: string[] = [], dismissed = false): PastJob => ({testType, targetId, findings: ids.map(id => ({id, dismissed}))});
const place = (items: EstimatedTest[], type: string, target: string | null) => items.findIndex(i => i.testType === type && i.targetId === target);
/** Every planned test once, with these findings. */
const round = (found: (i: EstimatedTest) => PastJob['findings'] = () => []): PastJob[] => plan().filter(i => i.action === 'run').map(i => ({testType: i.testType, targetId: i.targetId, findings: found(i)}));

test('nothing is lost: the same tests as a full run, one smoke test first, what disturbs the app last', () => {
  const all = plan(), items = inLearnedOrder(all, round());
  assert.deepEqual(items.map(i => `${i.action} ${i.testType} ${i.targetId}`).sort(), all.map(i => `${i.action} ${i.testType} ${i.targetId}`).sort());
  assert.equal(items[0].testType, 'smoke');
  assert.notEqual(items[1].testType, 'smoke', 'the smoke tests of other targets wait for their turn');
  assert.ok(place(items, 'load', 'api') > place(items, 'accessibility', 'admin'));
  assert.deepEqual(inLearnedOrder(all, round()), items, 'no chance in it');
});

test('what brought news comes first, on the target where it did', () => {
  const items = inLearnedOrder(plan(), [1, 2, 3].flatMap(n => round(i => i.testType === 'localization' && i.targetId === 'admin' ? [{id: 'bug ' + n, dismissed: false}] : [])));
  assert.equal(place(items, 'localization', 'admin'), 1, 'right after smoke');
  assert.match(items[1].reason, /3 new finding\(s\) in 3 run\(s\)/);
  assert.equal(place(items, 'localization', 'shop'), 2, 'the same type elsewhere is the next best guess');
});

test('a known open bug is no news again, one that came back is', () => {
  const useful = (...jobs: PastJob[]) => [...learn(jobs).arms.values()][0].useful;
  const bug = job('smoke', 'shop', ['a']), silent = job('smoke', 'shop');
  assert.equal(useful(bug, bug, bug), 1);
  assert.equal(useful(bug, silent, bug), 2);
  assert.equal(learn([job('sanity', 'shop', ['a']), bug]).arms.get(JSON.stringify(['smoke', 'shop']))!.useful, 0, 'another test had it already');
});

test('dismissed findings push a test back, below one that found nothing', () => {
  const items = inLearnedOrder(plan(), [1, 2, 3].flatMap(n => round(i => i.testType === 'accessibility' ? [1, 2, 3].map(k => ({id: `${n}.${k}`, dismissed: true})) : [])));
  assert.ok(place(items, 'accessibility', 'shop') > place(items, 'usability', null));
  assert.match(items[place(items, 'accessibility', 'shop')].reason, /9 finding\(s\) were dismissed/);
});

test('cost: of two equal tests the quicker one comes first', () => {
  const items = inLearnedOrder(plan({localization: 900}), round());
  assert.ok(place(items, 'accessibility', 'shop') < place(items, 'localization', 'shop'));
});

test('a test that never ran or was left out for long comes before one that ran and found nothing', () => {
  const without = round().filter(j => j.testType !== 'localization');
  assert.equal(place(inLearnedOrder(plan(), [...without, ...without]), 'localization', 'shop'), 1);
  const late = inLearnedOrder(plan(), [...round(), ...without, ...without, ...without]);
  assert.equal(place(late, 'localization', 'shop'), 1);
  assert.match(late[1].reason, /not run lately/);
});

test('a short run covers several types instead of one type on every target', () => {
  const history = [1, 2, 3].flatMap(n => round(i => i.testType === 'accessibility' || i.testType === 'localization' ? [1, 2, 3].map(k => ({id: `${i.testType} ${i.targetId} ${n}.${k}`, dismissed: false})) : []));
  assert.deepEqual(inLearnedOrder(plan(), history).slice(1, 5).map(i => i.testType).sort(), ['accessibility', 'accessibility', 'localization', 'localization']);
  assert.equal(new Set(inLearnedOrder(plan(), history).slice(1, 3).map(i => i.testType)).size, 2, 'each type once before any type twice');
});

test('a change moves the tests of its part of the app forward', () => {
  const items = inLearnedOrder(plan(), round(), {files: ['src/locales/coupons.json'], targets});
  // A translation can break the texts, the links and the layout.
  assert.deepEqual(items.slice(1, 4).map(i => `${i.testType} ${i.targetId}`).sort(), ['content-link-seo admin', 'localization admin', 'responsive admin']);
  assert.match(items[1].reason, /Changed translation file/);
  assert.ok(place(items, 'localization', 'shop') > 10, 'the change is not in this part');
});

test('a time limit: only what fits, and the rest is listed with the reason', () => {
  const items = inLearnedOrder(plan({load: 3600}), round(), {minutes: 5}), run = items.filter(i => i.action === 'run');
  assert.ok(run.reduce((n, i) => n + i.seconds, 0) <= 300);
  assert.equal(run[0].testType, 'smoke');
  assert.match(items[place(items, 'load', 'api')].reason, /Does not fit in 5 minutes/);
  assert.equal(items.length, plan().length);
});

test('a smoke test that does not fit is listed once, and no other test gets lost', () => {
  const items = inLearnedOrder(plan({smoke: 600}), round(), {minutes: 2}), key = (i: EstimatedTest) => `${i.testType} ${i.targetId}`;
  assert.deepEqual(items.map(key).sort(), plan().map(key).sort());
  assert.ok(items.filter(i => i.testType === 'smoke').every(i => i.action === 'skip'));
});

test('the command line: --next, with minutes, with a change', async () => {
  assert.deepEqual(await selectionOf([], {next: true}), {mode: 'next'});
  assert.deepEqual(await selectionOf([], {next: '45', files: 'a.ts,b.ts'}), {mode: 'next', minutes: 45, files: ['a.ts', 'b.ts']});
  await assert.rejects(selectionOf([], {next: 'soon'}), /number of minutes/);
  await assert.rejects(selectionOf([], {next: true, all: true}), /Choose one of/);
});

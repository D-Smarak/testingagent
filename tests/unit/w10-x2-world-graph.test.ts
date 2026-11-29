import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceBuild, buildFamilyOf, mergeWorldCell, mergeWorldEdge, mergeWorldRecipe, rankFrontier, recipeFailing, staleForBuild, worldGraphLaneAllowed,
  worldMergeBatchSchema, type StoredWorldCell, type StoredWorldRecipe, type WorldMergeBatch,
} from '../../packages/contracts/src/world-graph.ts';
import {assertWorldLane} from '../../apps/coordinator/src/services/world-graph.ts';
import {RemoteWorldGraph, storableStep} from '../../packages/worker/src/engines/flutter/world-graph-remote.ts';
import {MemoryWorldGraph} from '../../packages/worker/src/engines/flutter/explore-driver.ts';

const T0 = '2026-11-29T10:00:00.000Z', T1 = '2026-11-29T10:05:00.000Z', T2 = '2026-11-29T11:00:00.000Z';

test('X2.1 merge: new cells, revisits, late batches and visits add up', () => {
  const first = mergeWorldCell(undefined, {stateId: 's1', route: '/home', untriedActions: 6, visits: 2, seenAt: T1}, 'build-a', T1);
  assert.deepEqual([first.newEver, first.newForBuild], [true, true]);
  assert.equal(first.cell.visits, 2);
  const again = mergeWorldCell(first.cell, {stateId: 's1', route: null, untriedActions: 3, visits: 1, seenAt: T2}, 'build-a', T2);
  assert.deepEqual([again.newEver, again.newForBuild], [false, false]);
  assert.equal(again.cell.visits, 3);
  assert.equal(again.cell.route, '/home', 'a null route never erases a known one');
  assert.equal(again.cell.untriedActions, 3);
  // A batch observed earlier but arriving later cannot raise the untried count back up.
  const late = mergeWorldCell(again.cell, {stateId: 's1', route: '/home', untriedActions: 6, visits: 1, seenAt: T0}, 'build-a', T2);
  assert.equal(late.cell.untriedActions, 3);
  assert.equal(late.cell.firstSeenAt, T0);
  assert.equal(late.cell.lastSeenAt, T2);
});

test('X2.1 stale: a new build stales every cell until a run on that build revisits it', () => {
  const cells: StoredWorldCell[] = ['a', 'b', 'c'].map(id => mergeWorldCell(undefined, {stateId: id, route: '/' + id, untriedActions: 1, visits: 1}, 'build-1', T0).cell);
  assert.deepEqual(advanceBuild('build-1', 'build-1'), {changed: false, buildId: 'build-1'});
  assert.deepEqual(advanceBuild('build-1', 'build-2'), {changed: true, buildId: 'build-2'});
  const staled = staleForBuild(cells, 'build-2');
  assert.deepEqual(staled.map(c => c.stale), [true, true, true]);
  assert.deepEqual(staleForBuild(cells, 'build-1').map(c => c.stale), [false, false, false], 'same build: nothing goes stale');
  const revisit = mergeWorldCell(staled[1], {stateId: 'b', route: '/b', untriedActions: 0, visits: 1}, 'build-2', T1);
  assert.equal(revisit.newEver, false);
  assert.equal(revisit.newForBuild, true, 'revisiting a stale cell is new for this build');
  assert.equal(revisit.cell.stale, false);
  assert.equal(revisit.cell.lastBuildId, 'build-2');
  // Stale cells are in the frontier even with nothing untried (they must be re-confirmed); fresh empty ones are not.
  const frontier = rankFrontier([staled[0], revisit.cell, {...staled[2], untriedActions: 0}]);
  assert.deepEqual(frontier.map(c => c.stateId).sort(), ['a', 'c']);
});

test('X2.1 edges and recipes: counts add, shorter or working recipes win, failures are recorded', () => {
  const e1 = mergeWorldEdge(undefined, {fromState: 'a', toState: 'b', actionKey: 'tap|x', count: 2, changed: false}, 'b1');
  const e2 = mergeWorldEdge(e1, {fromState: 'a', toState: 'b', actionKey: 'tap|x', count: 1, changed: true}, 'b2');
  assert.deepEqual([e2.count, e2.changed, e2.lastBuildId], [3, true, 'b2']);

  const long = {stateId: 's', steps: [{kind: 'tap'}, {kind: 'tap'}, {kind: 'tap'}]};
  const short = {stateId: 's', steps: [{kind: 'tap'}, {kind: 'back'}]};
  let r: StoredWorldRecipe = mergeWorldRecipe(undefined, long, 'b1', T0).recipe;
  assert.equal(r.length, 3);
  const shorter = mergeWorldRecipe(r, short, 'b1', T1);
  assert.equal(shorter.replaced, true);
  r = shorter.recipe;
  assert.equal(mergeWorldRecipe(r, long, 'b1', T1).replaced, false, 'a longer recipe never replaces a shorter one');
  // Replay statistics on the same recipe; two failures out of three makes it "failing" and any recipe may replace it.
  r = mergeWorldRecipe(r, {...short, outcome: 'success'}, 'b1', T1).recipe;
  assert.deepEqual([r.attempts, r.successes, r.verifiedBuildId, r.stale], [1, 1, 'b1', false]);
  r = mergeWorldRecipe(r, {...short, outcome: 'failure'}, 'b2', T2).recipe;
  r = mergeWorldRecipe(r, {...short, outcome: 'failure'}, 'b2', T2).recipe;
  assert.deepEqual([r.attempts, r.successes, r.stale], [3, 1, true]);
  assert.equal(recipeFailing(r), true);
  assert.equal(mergeWorldRecipe(r, long, 'b2', T2).replaced, true, 'a failing recipe is replaced even by a longer one');
  assert.equal(mergeWorldRecipe(r, {...long, outcome: 'failure'}, 'b2', T2).replaced, false, 'a failed replay of another list never replaces');
  assert.deepEqual(staleForBuild([{...r, stale: false}], 'b1')[0].stale, false, 'a recipe verified on the build stays fresh');
});

test('X2.1 lanes: only synthetic lanes (environment kind local) may write the map', () => {
  assert.equal(worldGraphLaneAllowed('local'), true);
  for (const kind of ['staging', 'production', '', undefined, null]) assert.equal(worldGraphLaneAllowed(kind as any), false);
  assert.throws(() => assertWorldLane('staging'), (e: any) => e.statusCode === 403 && /synthetic lanes/.test(e.message));
  assert.throws(() => assertWorldLane('production'), /synthetic lanes/);
  assert.doesNotThrow(() => assertWorldLane('local'));
  assert.equal(buildFamilyOf({platform: 'android', packageName: 'com.nepolive.nepo_live.dev', flavor: 'dev'}), 'android:com.nepolive.nepo_live.dev:dev');
  // Batches are bounded and strict.
  assert.throws(() => worldMergeBatchSchema.parse({platform: 'android', buildFamily: 'f', buildId: 'b', cells: [], extra: 1}));
  assert.throws(() => worldMergeBatchSchema.parse({platform: 'mainframe', buildFamily: 'f', buildId: 'b'}));
});

/** An in-process stand-in for the coordinator: the same pure merge the service applies, kept across "restarts". */
function fakeCoordinator() {
  const store = {buildId: null as string | null, cells: new Map<string, StoredWorldCell>(), recipes: new Map<string, StoredWorldRecipe>()};
  let down = false, calls = 0;
  const transport = async (path: string, body: any) => {
    calls++;
    if (down) throw Error('coordinator unavailable');
    if (path.endsWith('/snapshot')) {
      const cells = [...store.cells.values()];
      return {buildId: store.buildId, known: cells.map(c => ({stateId: c.stateId, route: c.route, stale: c.stale, untriedActions: c.untriedActions, visits: c.visits})),
        frontier: rankFrontier(cells), recipes: [...store.recipes.values()].map(r => ({stateId: r.stateId, route: r.route, steps: r.steps, addressed: r.addressed, successRate: null, verifiedAt: r.verifiedAt, stale: r.stale}))};
    }
    const batch: WorldMergeBatch = worldMergeBatchSchema.parse(body.batch);
    if (advanceBuild(store.buildId, batch.buildId).changed) for (const [k, c] of store.cells) store.cells.set(k, staleForBuild([c], batch.buildId)[0]);
    store.buildId = batch.buildId;
    for (const cell of batch.cells) store.cells.set(cell.stateId, mergeWorldCell(store.cells.get(cell.stateId), cell, batch.buildId, T1).cell);
    for (const rec of batch.recipes) store.recipes.set(rec.stateId, mergeWorldRecipe(store.recipes.get(rec.stateId), rec, batch.buildId, T1).recipe);
    return {ok: true};
  };
  return {store, transport, setDown: (v: boolean) => { down = v; }, calls: () => calls};
}

const job = {id: '00000000-0000-4000-8000-000000000001', fence: '00000000-0000-4000-8000-000000000002'};

test('X2.1 remote graph: buffered, flushed in batches, survives a restart, stales on a new build', async () => {
  const coord = fakeCoordinator();
  const opened = await RemoteWorldGraph.open({job, platform: 'android', buildFamily: 'android:pkg', buildId: 'build-1', transport: coord.transport, flushEvery: 3});
  assert.equal(opened.remote, true);
  const g = opened.graph as RemoteWorldGraph;
  assert.deepEqual(g.recordCell({stateId: 'home', route: '/home', untriedActions: 4}), {newForBuild: true, newEver: true});
  assert.deepEqual(g.recordCell({stateId: 'home', route: '/home', untriedActions: 3}), {newForBuild: false, newEver: false});
  g.recordEdge({fromState: 'home', toState: 'post', actionKey: 'tap|tap#0@mid', changed: true});
  g.recordCell({stateId: 'post', route: '/post/1', untriedActions: 2});
  await g.flush();
  assert.ok(g.stats.flushes >= 1 && g.stats.failedFlushes === 0);
  assert.equal(coord.store.cells.get('home')!.visits, 2, 'visits aggregated before sending');
  g.recordRecipe({stateId: 'post', steps: [{kind: 'type', actionId: 'p', label: 'Password', center: [1, 1], text: 'Synthetic#Pass1', isSecret: true}, {kind: 'tap', actionId: 'x', label: 'Open', center: [1, 1]}]});
  await g.flush();
  assert.ok(!JSON.stringify([...coord.store.recipes.values()]).includes('Synthetic#Pass1'), 'secret text never leaves the worker');

  // "Restart": a new run on the same build opens the stored map; known cells are not new.
  const run2 = (await RemoteWorldGraph.open({job, platform: 'android', buildFamily: 'android:pkg', buildId: 'build-1', transport: coord.transport})).graph as RemoteWorldGraph;
  assert.deepEqual(run2.recordCell({stateId: 'post', route: '/post/1', untriedActions: 1}), {newForBuild: false, newEver: false});
  assert.ok(run2.recipeTo('post'), 'recipes come back from the coordinator');
  assert.ok(run2.frontier().some(c => c.stateId === 'home'), 'frontier includes cells seen in earlier runs');

  // New build: everything known is stale (in the frontier) until revisited; revisits are new for the build, not ever.
  const run3 = (await RemoteWorldGraph.open({job, platform: 'android', buildFamily: 'android:pkg', buildId: 'build-2', transport: coord.transport})).graph as RemoteWorldGraph;
  assert.ok(run3.frontier().every(c => c.stale));
  assert.deepEqual(run3.recordCell({stateId: 'home', route: '/home', untriedActions: 3}), {newForBuild: true, newEver: false});
  await run3.flush();
  assert.equal(coord.store.cells.get('post')!.stale, true, 'unvisited cell stays stale on the new build');
  assert.equal(coord.store.cells.get('home')!.stale, false);
});

test('X2.1 remote graph: coordinator unavailable — open falls back to memory; flush failures keep a bounded buffer', async () => {
  const coord = fakeCoordinator();
  coord.setDown(true);
  const opened = await RemoteWorldGraph.open({job, platform: 'android', buildFamily: 'f', buildId: 'b', transport: coord.transport});
  assert.equal(opened.remote, false);
  assert.ok(opened.graph instanceof MemoryWorldGraph);
  assert.match(opened.reason!, /unavailable/);

  coord.setDown(false);
  const g = (await RemoteWorldGraph.open({job, platform: 'android', buildFamily: 'f', buildId: 'b', transport: coord.transport, flushEvery: 1000, maxBuffer: 5})).graph as RemoteWorldGraph;
  coord.setDown(true);
  for (let i = 0; i < 8; i++) g.recordCell({stateId: 's' + i, route: '/r' + i, untriedActions: 1});
  await g.flush();
  assert.equal(g.stats.failedFlushes, 1);
  assert.equal(g.stats.degraded, true);
  assert.equal(g.stats.dropped, 3, 'oldest dropped beyond maxBuffer');
  assert.equal(g.frontier(100).length, 8, 'the run keeps its own map while the coordinator is away');
  coord.setDown(false);
  await g.flush();
  assert.equal(g.stats.degraded, false);
  assert.equal(coord.store.cells.size, 5);
  assert.equal((storableStep({kind: 'type', actionId: 'a', label: 'x'.repeat(200), center: [0, 0], text: 'hello'}) as {label: string}).label.length, 80);
});

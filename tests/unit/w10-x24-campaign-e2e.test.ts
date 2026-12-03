import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  authRoutePrefixesOf, campaignSpecSchema, catalogFrontier, explorableFrontier, featureMapRoutes, partitionFrontier, partitionStartRoute, routeInRegion, stickyPartIndex,
} from '../../packages/contracts/src/campaigns.ts';
import {createCampaign} from '../../apps/coordinator/src/services/campaigns.ts';
import {resolvePlugins} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {gymDefaultChecks} from '../../packages/worker/src/gym/gym-checks.ts';
import {createGym} from '../../packages/worker/src/gym/gym-driver.ts';
import {runExploreLoop} from '../../packages/worker/src/gym/gym-explore.ts';
import {gymCleanRoomGate} from '../../packages/worker/src/gym/gym-gate.ts';
import {defaultSlot} from '../../packages/worker/src/gym/run.ts';
import {buildShape} from '../../scripts/ta-bench/gym/shapes.ts';
import {SimCoordinatorDb} from '../../scripts/ta-bench/campaign-sim/coordinator-db.ts';
import {gymFeatureMap, runCampaignE2E} from '../../scripts/ta-bench/campaign-sim/campaign-sim.ts';

/**
 * W10 X2.4 bar A2 (Tier S): "build ready → gate → cluster → rank → board → diagnosis" with no manual step, running the
 * real coordinator campaign engine, job creation (policy, allowlist, grants) and world-graph merge against the
 * in-memory database, with simulated gym workers. Plus the X5.4 planner pieces bar M5 measures.
 */

test('A2 end to end (gym small-form): one build upload, then every stage runs with no manual step', async () => {
  const r = await runCampaignE2E({shape: buildShape('small-form'), seed: 20261203, devices: 3, waves: 2, slotMinutes: 5});
  assert.equal(r.campaign?.trigger, 'build-ready', 'the campaign was started by the build, not by hand');
  assert.equal(r.campaign?.status, 'finished');
  assert.equal(r.automation.manualStepsAfterBuildReady, 0);
  assert.deepEqual(r.automation.jobsByEngine, {'apk-import': 1, 'mobile-explore': 6, 'repro-gate-mobile': 2, diagnose: 1});
  assert.equal(r.slots.length, 6);
  for (const s of r.slots) {
    assert.equal(s.status, 'finished', `slot ${s.ordinal}`);
    assert.deepEqual(Object.keys(s.stages).sort(), ['board', 'cluster', 'diagnosis', 'gate', 'rank']);
    assert.ok(Object.values(s.stages).every(st => ['done', 'skipped'].includes(st as string)), `slot ${s.ordinal}: ${JSON.stringify(s.stages)}`);
  }
  // Three devices, each on its own part of the map: the first wave is seeded from the Feature Map, not all at home.
  assert.equal(new Set(r.slots.map(s => s.device)).size, 3);
  assert.equal(new Set(r.cellLog.filter(c => c.wave === 0).map(c => c.startRoute)).size, 3);
  assert.ok(r.cellLog.filter(c => c.wave === 0).every(c => c.seeded));
  // The gate confirmed the planted error screen in a clean room (0 model calls), it reached the board as an incident,
  // its replay stays quarantined, and diagnosis ran on it.
  assert.ok(r.pipeline.confirmed >= 1 && r.pipeline.incidents >= 1 && r.pipeline.diagnoses >= 1, JSON.stringify(r.pipeline));
  assert.equal(r.pipeline.quarantinedReplays, r.pipeline.candidates);
  assert.equal(r.ranked[0].confirmed > 0, true, 'a gate-confirmed cluster ranks first');
  assert.equal(r.ranked[0].defectClass, 'error-screen');
  // Coverage report fields, and the recovery tick found no job end the bus missed.
  assert.ok(r.coverage.routes > 0 && r.coverage.worldCells > 0 && r.coverage.simDeviceMinutes > 0);
  assert.equal(r.automation.recoveryTick.resumed, 0);
  // The real SQL paths ran (job creation with grant checks, world-graph merge, frontier, pipeline stages).
  const sql = Object.keys(r.sqlStatements).join('\n');
  for (const shape of ['INSERT INTO jobs', 'device_package_grants', 'INSERT INTO world_cells', 'untried_actions > 0 OR stale', 'UPDATE campaign_stages'])
    assert.ok(sql.includes(shape), shape);
});

test('A2 the campaign engine refuses non-synthetic lanes; the sim database refuses SQL it does not know', async () => {
  const db = new SimCoordinatorDb();
  const {projectId} = db.addProject({schemaVersion: 2, name: 'lanes', environments: [{name: 'staging', kind: 'staging', origin: 'https://staging.example.test'}, {name: 'local', kind: 'local', origin: 'http://127.0.0.1:18490'}]});
  await assert.rejects(createCampaign(db as any, {projectId, trigger: 'manual', triggerKey: 'manual:s', spec: {environment: 'staging', packageName: 'internal.testingagent.pilot', budgetDeviceMinutes: 30}}, 't'), /synthetic lanes only/);
  const blocked = await createCampaign(db as any, {projectId, trigger: 'manual', triggerKey: 'manual:l', spec: {environment: 'local', packageName: 'internal.testingagent.pilot', budgetDeviceMinutes: 30}}, 't');
  assert.equal(blocked.campaign.status, 'blocked', 'no build and no granted device: blocked, nothing dispatched');
  assert.equal(db.t.jobs.length, 0);
  await assert.rejects(db.query('DELETE FROM campaigns'), /unhandled SQL/);
});

test('X5.4 planner: Feature Map seed, auth screens left out, regions, sticky parts', () => {
  const cfg = {targets: [{kind: 'flutter', explorer: {authRoutePrefixes: ['/sign-in', '/onboarding']}}],
    featureMap: [{routes: ['/inbox', '/inbox/*', '/l/thread/*', '/me', '/me/wallet', '/shop/:id', '/sign-in']}]};
  const seed = explorableFrontier(catalogFrontier(featureMapRoutes(cfg)), authRoutePrefixesOf(cfg));
  assert.deepEqual(seed.map(c => c.route), ['/inbox', '/l/thread', '/me', '/me/wallet']);
  assert.ok(seed.every(c => c.stateId.startsWith('catalog:') && c.untriedActions === 1));
  assert.deepEqual(explorableFrontier([{route: '/sign-in'}, {route: '/sign-in/otp'}, {route: '/sign-inner'}, {route: null}], ['/sign-in']).map(c => c.route), ['/sign-inner', null]);
  // Regions: `a` covers its subtree, `a/b` its own, `a/` only the root, `a#x` like `a`.
  assert.equal(routeInRegion('/feed/post/:id', 'feed'), true);
  assert.equal(routeInRegion('/feed', 'feed/post'), false);
  assert.equal(routeInRegion('/feed', 'feed/'), true);
  assert.equal(routeInRegion('/feed/post', 'feed/'), false);
  assert.equal(routeInRegion('/feed/x', 'feed#a'), true);
  assert.equal(routeInRegion(null, 'feed'), false);
  // A region heavier than a fair share is split by its second segment, so three devices get whole regions each.
  const form = catalogFrontier(gymFeatureMap(buildShape('small-form'))[0].routes);
  const parts = partitionFrontier(form, 3);
  assert.ok(parts.every(p => p.stateIds.length > 0));
  assert.equal(new Set(parts.flatMap(p => p.stateIds)).size, form.length);
  assert.ok(parts.flatMap(p => p.regions).every(r => !r.includes('#')), 'no cell halves: every part is whole regions');
  assert.equal(partitionStartRoute({routes: ['/form/survey/done', '/form/survey', '/x/:id']}), '/form/survey');
  // Sticky: the part holding the device's previous start region wins; otherwise the rotation index.
  const ps = [{regions: ['search'], stateIds: ['a'], routes: ['/search']}, {regions: ['cart', 'catalogue/books'], stateIds: ['b'], routes: ['/cart']}, {regions: ['orders'], stateIds: [], routes: []}];
  assert.equal(stickyPartIndex(ps, {regions: ['cart', 'catalogue/toys'], startRoute: '/cart'}, 0), 1);
  assert.equal(stickyPartIndex(ps, {regions: ['catalogue/books', 'search'], startRoute: '/search'}, 1), 0);
  assert.equal(stickyPartIndex(ps, undefined, 1), 1);
  assert.equal(stickyPartIndex(ps, {regions: ['nowhere']}, 2), 0, 'an empty fallback part is skipped');
  assert.equal(campaignSpecSchema.parse({environment: 'local', packageName: 'internal.testingagent.pilot', budgetDeviceMinutes: 30}).assignment, 'sticky');
});

test('X5.4 gym fence: a fenced explorer keeps to its region; finding paths replay from a clean install', async () => {
  const shape = buildShape('small-form');
  const run = async (fence?: string[]) => {
    const gym = createGym(shape, 7);
    const res = await runExploreLoop(resolvePlugins('w10', gym.driver, {checks: gymDefaultChecks()}),
      {...defaultSlot(shape), seed: 7, startRoute: '/form/survey', fence, keepCells: true, keepFindingPaths: true, idle: ms => gym.driver.idle(ms)});
    await gym.driver.close();
    return res;
  };
  const fenced = await run(['form/survey']), free = await run();
  assert.ok((fenced.fenceReturns ?? 0) > 0);
  const outside = (r: typeof fenced) => r.routes.filter(x => !routeInRegion(x, 'form/survey')).length;
  assert.ok(outside(fenced) < outside(free), `fenced ${fenced.routes} vs free ${free.routes}`);
  assert.equal(free.fenceReturns, undefined);
  // Every finding path starts from a clean install (sign-in first) and reproduces in the clean-room gate.
  assert.ok(fenced.findings.length >= 1);
  for (const f of fenced.findings) {
    const p = fenced.findingPaths![f.signature];
    assert.equal(p[0].kind, 'type', 'the sign-in comes first');
    const v = await gymCleanRoomGate(shape, {id: crypto.randomUUID(), signature: f.signature, path: p}, {seed: 7});
    assert.equal(v.reproduced, true, `${f.signature}: ${JSON.stringify(v.replays.map(x => x.signatures))}`);
    assert.equal(v.modelCalls, 0);
  }
});

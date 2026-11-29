import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {
  CAMPAIGN_STAGES, MAX_SLOT_MINUTES, campaignEventAction, campaignPolicySchema, campaignSpecSchema, campaignStatusFromSlots, campaignTriggerKey, clusterFindings,
  dispatchAllowed, duplicateVisitShare, gateEngineFor, gateLeases, nextStage, nightlyDue, partitionFrontier, partitionIndexFor, planSlots, rankClusters, slotLeases,
  slotStatusFromJob, type FrontierCellLite,
} from '../../packages/contracts/src/campaigns.ts';
import {declaredLeasesSchema, leaseGrantable} from '../../apps/coordinator/src/services/leases.ts';
import {EventBus} from '../../apps/coordinator/src/services/event-bus.ts';
import {attachCampaignEngine} from '../../apps/coordinator/src/services/campaigns.ts';

const spec = (over: object = {}) => campaignSpecSchema.parse({environment: 'local', packageName: 'internal.testingagent.pilot', budgetDeviceMinutes: 360, ...over});

test('X2.4 slots: a budget becomes ≤30-minute slots, one device each, round-robin; never over budget', () => {
  const s = planSlots(spec(), ['d1', 'd2', 'd3']);
  assert.equal(s.length, 12);
  assert.ok(s.every(x => x.minutes <= MAX_SLOT_MINUTES));
  assert.equal(s.reduce((n, x) => n + x.minutes, 0), 360);
  assert.deepEqual(s.slice(0, 4).map(x => x.deviceId), ['d1', 'd2', 'd3', 'd1']);
  assert.deepEqual([s[3].wave, s[3].deviceIndex], [1, 0]);
  const odd = planSlots(spec({budgetDeviceMinutes: 75, slotMinutes: 20}), ['d1']);
  assert.deepEqual(odd.map(x => x.minutes), [20, 20, 20, 15]);
  assert.equal(planSlots(spec(), []).length, 0);
  assert.throws(() => campaignSpecSchema.parse({environment: 'local', packageName: 'internal.testingagent.pilot', budgetDeviceMinutes: 60, slotMinutes: 45}), 'slot > 30 minutes refused');
  assert.throws(() => campaignPolicySchema.parse({name: 'n', triggers: ['nightly'], spec: spec()}), /nightlyHourUtc/);
});

function syntheticFrontier(): FrontierCellLite[] {
  const areas = ['home', 'shop', 'messages', 'profile', 'settings', 'live'];
  const out: FrontierCellLite[] = [];
  areas.forEach((a, i) => { for (let j = 0; j < 4 + i; j++) out.push({stateId: `${a}#${j}`, route: `/${a}/${j % 2 ? 'list' : 'detail'}/${j}`, untriedActions: (i + j) % 5, stale: j % 3 === 0}); });
  return out;
}

test('X2.4 frontier partitioning: disjoint, covering, balanced; devices rotate over parts by wave', () => {
  const cells = syntheticFrontier();
  const parts = partitionFrontier(cells, 3);
  const ids = parts.flatMap(p => p.stateIds);
  assert.equal(ids.length, cells.length, 'every frontier cell is assigned');
  assert.equal(new Set(ids).size, ids.length, 'no cell in two parts');
  const regions = parts.flatMap(p => p.regions);
  assert.equal(new Set(regions).size, regions.length, 'a region belongs to one device');
  const w = parts.map(p => p.weight);
  assert.ok(Math.max(...w) / Math.min(...w) < 1.6, `balanced weights ${w}`);
  assert.equal(duplicateVisitShare(parts.map(p => p.stateIds)), 0);
  // More devices than regions: the heaviest region is split, still disjoint.
  const many = partitionFrontier(cells.filter(c => c.route!.startsWith('/home') || c.route!.startsWith('/shop')), 4);
  assert.ok(many.every(p => p.stateIds.length > 0), 'no idle device');
  assert.equal(new Set(many.flatMap(p => p.stateIds)).size, many.flatMap(p => p.stateIds).length);
  // Rotation: in each wave every device gets a different part, and across waves a device changes parts.
  for (let wave = 0; wave < 3; wave++) assert.equal(new Set([0, 1, 2].map(d => partitionIndexFor({deviceIndex: d, wave}, 3))).size, 3);
  assert.notEqual(partitionIndexFor({deviceIndex: 0, wave: 0}, 3), partitionIndexFor({deviceIndex: 0, wave: 1}, 3));
  assert.equal(duplicateVisitShare([['a', 'b'], ['b', 'c'], ['d']]), 0.4);
  assert.deepEqual(partitionFrontier([], 2).map(p => p.stateIds.length), [0, 0]);
});

test('X2.4 leases: slots hold the lane lease shared, a restoring gate exclusive — a restore never runs under a live slot', () => {
  const slot = slotLeases('nepolive', 'local'), gate = gateLeases('nepolive', 'local', true);
  assert.deepEqual(slot, [{name: 'fixture:nepolive:local', mode: 'shared'}]);
  assert.deepEqual(gate, [{name: 'fixture:nepolive:local', mode: 'exclusive'}]);
  assert.deepEqual(gateLeases('nepolive', 'local', false), [], 'a gate that does not restore needs no lane lease');
  declaredLeasesSchema.parse([...slot]);
  declaredLeasesSchema.parse([...gate]);
  // The existing lease decision (services/leases.ts, model-checked): exclusive is refused while any slot holds it shared.
  assert.equal(leaseGrantable('exclusive', [{mode: 'shared', holder: 'slot-job:f1'}], 'gate-job:f2'), false);
  assert.equal(leaseGrantable('shared', [{mode: 'shared', holder: 'slot-job:f1'}], 'slot-job-2:f3'), true, 'explorers share the lane');
  assert.equal(leaseGrantable('shared', [{mode: 'exclusive', holder: 'gate-job:f2'}], 'slot-job-2:f3'), false, 'no slot starts during a restore');
  // Drain barrier: no new slot while a restoring gate waits or runs (so the gate is not starved).
  assert.equal(dispatchAllowed([{stage: 'gate', status: 'running', restores: true}]), false);
  assert.equal(dispatchAllowed([{stage: 'gate', status: 'running', restores: false}, {stage: 'gate', status: 'done', restores: true}]), true);
  assert.throws(() => slotLeases('bad name!', 'local'), /Invalid lane lease/);
});

test('X2.4 pipeline, triggers and statuses', () => {
  assert.deepEqual([...CAMPAIGN_STAGES], ['gate', 'cluster', 'rank', 'board', 'diagnosis']);
  assert.equal(nextStage('gate'), 'cluster');
  assert.equal(nextStage('diagnosis'), undefined);
  assert.equal(gateEngineFor('android'), 'repro-gate-mobile');
  assert.equal(gateEngineFor('web'), 'repro-gate');
  assert.equal(campaignTriggerKey('build-ready', {policyId: 'p', buildJobId: 'b'}), 'build:b:p');
  assert.equal(campaignTriggerKey('nightly', {policyId: 'p', day: '2026-11-29'}), 'nightly:p:2026-11-29');
  assert.equal(nightlyDue(2, new Date('2026-11-29T01:59:00Z')), undefined);
  assert.equal(nightlyDue(2, new Date('2026-11-29T02:00:00Z')), '2026-11-29');
  assert.equal(nightlyDue(null, new Date()), undefined);
  assert.deepEqual(['passed', 'failed', 'blocked', 'cancelled', 'running'].map(slotStatusFromJob), ['finished', 'finished', 'blocked', 'blocked', undefined]);
  assert.equal(campaignStatusFromSlots([{status: 'finished'}, {status: 'enqueued'}], 0), 'running');
  assert.equal(campaignStatusFromSlots([{status: 'finished'}], 1), 'running', 'open pipeline stages keep it running');
  assert.equal(campaignStatusFromSlots([{status: 'finished'}, {status: 'blocked'}], 0), 'finished');
  assert.equal(campaignStatusFromSlots([{status: 'blocked'}], 0), 'blocked');
  assert.deepEqual(campaignEventAction({type: 'job.updated', data: {id: 'j', status: 'passed', engine: 'apk-import'}}), {action: 'build-ready', jobId: 'j'});
  assert.deepEqual(campaignEventAction({type: 'job.updated', data: {id: 'j', status: 'failed', engine: 'mobile-explore'}}), {action: 'job-finished', jobId: 'j'});
  assert.equal(campaignEventAction({type: 'job.updated', data: {id: 'j', status: 'running', engine: 'mobile-explore'}}), undefined);
  assert.equal(campaignEventAction({type: 'job.step', data: {id: 'j'}}), undefined);
});

test('X2.4 cluster and rank: confirmed (gate) findings outrank candidates; clusters group by class and route', () => {
  const clusters = clusterFindings([
    {id: 'a', defectClass: 'http-5xx', route: '/post/41', probeKey: 'k', summary: 's', confirmed: true, severity: 'high'},
    {id: 'b', defectClass: 'http-5xx', route: '/post/77', probeKey: 'k', summary: 's', confirmed: false},
    {id: 'c', defectClass: 'overflow', route: '/home', probeKey: 'k', summary: 's', confirmed: false, severity: 'high'},
  ]);
  assert.equal(clusters.length, 2);
  const http = clusters.find(c => c.defectClass === 'http-5xx')!;
  assert.deepEqual([http.route, http.members, http.confirmed, http.severity], ['/post/:id', ['a', 'b'], 1, 'high']);
  const ranked = rankClusters(clusters);
  assert.deepEqual(ranked.map(r => [r.defectClass, r.rank]), [['http-5xx', 1], ['overflow', 2]]);
});

test('X2.4 trigger wiring on the EventBus (no database): build-ready and job ends reach the handlers in order', async () => {
  const bus = new EventBus(() => new pg.Client({}));
  const seen: string[] = [];
  const w = attachCampaignEngine(bus, {
    buildReady: async id => { await new Promise(r => setTimeout(r, 5)); seen.push('build:' + id); },
    jobFinished: async id => { seen.push('end:' + id); if (id === 'boom') throw Error('handler failed'); },
  }, m => seen.push('log:' + m.slice(0, 30)));
  bus.publish('job.updated', {id: 'b1', status: 'passed', engine: 'flutter-build'});
  bus.publish('job.updated', {id: 's1', status: 'running', engine: 'mobile-explore'});
  bus.publish('job.updated', {id: 'boom', status: 'failed', engine: 'mobile-explore'});
  bus.publish('job.updated', {id: 's2', status: 'blocked', engine: 'mobile-explore'});
  bus.publish('worker.heartbeat', {workerId: 'w'});
  await w.idle();
  assert.deepEqual(seen, ['build:b1', 'end:boom', 'log:campaign job-finished boom fai', 'end:s2']);
  w.detach();
  bus.publish('job.updated', {id: 's3', status: 'passed', engine: 'mobile-explore'});
  await w.idle();
  assert.equal(seen.length, 4, 'detached');
});

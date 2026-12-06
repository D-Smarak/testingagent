import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mobileScenarioInputSchema, planPrompt, planScenarioJob} from '../../packages/contracts/src/index.ts';
import {promptRunJobBodies, repoScenarios, scenariosForPlan} from '../../apps/coordinator/src/services/prompt-runs.ts';
import {GoalSteer, MAX_PICKS_PER_CONTROL} from '../../packages/worker/src/engines/flutter/explore-goals.ts';
import type {ExploreAction} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {exploreDirect} from '../../packages/worker/src/engines/flutter/explore-direct.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {detectAccessibility, type A11yNode} from '../../packages/worker/src/engines/flutter/checks/f05-accessibility.ts';
import {scenarioSecrets} from '../../packages/worker/src/engines/scenario/index.ts';
import {DriverRoleRunner} from '../../packages/worker/src/engines/scenario/runner.ts';
import {VirtualClock} from '../../packages/worker/src/engines/scenario/clock.ts';

/** D-42 (prompt run 79e09327): goal-directed rule walker, grouped unlabelled-control findings, scenario usernames from the run. */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
const project = {id: '00000000-0000-4000-8000-0000000000aa', name: 'nepolive', config: manifest};
const OWNER = 'Test the calling feature, messaging feature between two users using mac-mini 2 emulators';
const GOALS = [OWNER, 'Message and call only the other test account @ta_w11_user1; never anyone else', 'Explore the Private Messaging & Chat'];

let n = 0;
const act = (label: string, kind: ExploreAction['kind'] = 'button', over: Partial<ExploreAction> = {}): ExploreAction => {
  n++;
  return {id: `a${n}`, controlKey: `${kind}:${label}`, kind, label, hint: '', identifier: '', obscured: false, focused: false, enabled: true,
    box: {left: 0, top: n * 50, right: 100, bottom: n * 50 + 48}, center: [50, n * 50 + 24], ...over} as ExploreAction;
};

test('goal steer: topics come from goals and prompt-run areas (Feature Map key controls and routes); nothing to steer is undefined', () => {
  const g = GoalSteer.from({goals: GOALS, areas: ['private-messaging', 'live-reels-games'], featureMap: manifest.featureMap, peerUsername: 'ta_w11_user1'})!;
  assert.deepEqual(g.topics.map(t => t.id), ['messaging', 'calls', 'live-reels-games']);
  assert.deepEqual(g.routeTopics('/chats-list'), ['messaging'], 'a Feature Map route of the area');
  assert.deepEqual(g.routeTopics('/video-call'), ['calls', 'live-reels-games']);
  assert.deepEqual(g.routeTopics('/profile'), []);
  assert.equal(GoalSteer.from({goals: ['Check the settings page'], areas: []}), undefined);
  assert.equal(GoalSteer.from({goals: [], areas: ['private-messaging']})!.topics[0]!.id, 'messaging');
});

test('goal steer: peer > topic > people search; contact controls only with the peer alone on screen; capped per control', () => {
  const g = GoalSteer.from({goals: GOALS, peerUsername: 'ta_w11_user1'})!;
  // Home: a Messages tab (not a contact action for the gate), a Search field, a Call button with no peer on screen.
  const home = [act('Reels'), act('Call'), act('Messages'), act('Search', 'textField')];
  const p1 = g.pick({stateId: 's1', route: '/home', actions: home, labels: ['Reels', 'Call', 'Messages']})!;
  assert.equal(p1.target.label, 'Messages');
  assert.equal(p1.tier, 'topic');
  // Messages tab used up after MAX_PICKS_PER_CONTROL picks; then the people search, typed with the peer username.
  for (let i = 1; i < MAX_PICKS_PER_CONTROL; i++) g.pick({stateId: 's1', route: '/home', actions: home, labels: []});
  const p2 = g.pick({stateId: 's1', route: '/home', actions: home, labels: []})!;
  assert.equal(p2.action.kind, 'type');
  assert.equal((p2.action as any).text, 'ta_w11_user1');
  assert.equal(p2.tier, 'opener');
  // Search results: the peer row first, never the stranger.
  const results = [act('@stranger_x'), act('@ta_w11_user1')];
  assert.equal(g.pick({stateId: 's2', route: '/search', actions: results, labels: ['@stranger_x', '@ta_w11_user1']})!.target.label, '@ta_w11_user1');
  // Peer profile: Message offered (peer alone); with another handle on screen it is not.
  const prof = [act('Message'), act('Follow')];
  assert.equal(g.pick({stateId: 's3', route: '/profile', actions: prof, labels: ['@ta_w11_user1', 'Message']})!.target.label, 'Message');
  const crowd = [act('Message', 'button', {controlKey: 'button:Message#2'})];
  assert.equal(g.pick({stateId: 's4', route: '/other', actions: crowd, labels: ['@ta_w11_user1', '@someone_else']}), undefined);
  // Unlabelled controls are never goal picks.
  assert.equal(g.pick({stateId: 's5', route: '/x', actions: [act('button@(1,2)', 'button', {unlabeled: true})], labels: []}), undefined);
});

test('goal steer: hops along known edges to a state that still has a goal control', () => {
  const g = GoalSteer.from({goals: ['Test messaging']})!;
  const inbox = [act('Inbox')];
  g.observe('sInbox', '/menu', inbox, []);
  const home = [act('Menu'), act('Reels')];
  const pick = g.pick({stateId: 'sHome', route: '/home', actions: home, labels: []},
    [{fromState: 'sHome', toState: 'sInbox', actionKey: 'button:Menu', label: 'Menu', kind: 'tap', count: 1, changed: true} as any])!;
  assert.equal(pick.tier, 'hop');
  assert.equal(pick.target.label, 'Menu');
});

test('rule walker with goals reaches chat and the peer; without goals it does not; goal coverage reported', async () => {
  const app: FakeApp = {start: '/home', screens: {
    '/home': {controls: [{label: 'Reels', to: '/my-reel'}, {label: 'Profile', to: '/profile'}, {label: 'Friends', to: '/friends'}, {label: 'Settings', to: '/settings'}, {label: 'Wallet', to: '/wallet'}, {label: 'Messages', to: '/chats-list'}]},
    '/my-reel': {controls: [{label: 'Next', to: '/my-reel'}]},
    '/profile': {controls: [{label: 'Edit', to: '/profile'}]},
    '/friends': {controls: [{label: 'Followers', to: '/friends'}]},
    '/settings': {controls: [{label: 'Language', to: '/settings'}]},
    '/wallet': {controls: [{label: 'History', to: '/wallet'}]},
    '/chats-list': {controls: [{label: 'Search people', kind: 'textField'}, {label: '@ta_w11_user1', to: '/chat'}]},
    '/chat': {controls: [{label: 'Video call', to: '/video-call'}], text: ['@ta_w11_user1']},
    '/video-call': {controls: [{label: 'End', to: '/chat'}], text: ['@ta_w11_user1']},
  }};
  const outDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'd42-goal-'));
  const steered = await exploreDirect({driver: new FakeExploreDriver(app, 'G1'), profile: 'w10', seed: 1, maxSteps: 6, maxMinutes: 1, outDir: outDir(),
    goals: GOALS, peer: {role: 'user1', username: 'ta_w11_user1'}});
  assert.ok(steered.tapRoutes.includes('/chats-list'), steered.tapRoutes.join(','));
  assert.ok(steered.tapRoutes.includes('/chat'), steered.tapRoutes.join(','));
  assert.ok(steered.tapRoutes.includes('/video-call'), steered.tapRoutes.join(','));
  const cov = steered.goalCoverage!;
  assert.ok(cov.goalRoutesReached.includes('/chat') && cov.goalRoutesReached.includes('/video-call'));
  assert.ok(cov.goalControlsReached >= 3 && cov.steeredSteps >= 3 && cov.peerSeen);
  assert.match(cov.line, /^goal coverage: \d+ goal route\(s\) reached/);
  const plain = await exploreDirect({driver: new FakeExploreDriver(app, 'G2'), profile: 'w10', seed: 1, maxSteps: 6, maxMinutes: 1, outDir: outDir()});
  assert.equal(plain.goalCoverage, undefined);
  assert.ok(!plain.tapRoutes.includes('/chat'));
});

const node = (over: Partial<A11yNode>): A11yNode => ({label: '', role: 'button', interactive: true, rectDp: {left: 24, top: 48, right: 96, bottom: 120}, ...over});
test('unlabelled controls: one low finding per route, count plus examples by role, no coordinates, signature per route', () => {
  const nodes = [...Array.from({length: 9}, (_, i) => node({rectDp: {left: i * 60, top: 48, right: i * 60 + 56, bottom: 104}})), node({role: 'textField'}), node({role: 'textField', rectDp: {left: 0, top: 300, right: 300, bottom: 356}}),
    node({label: 'Save'}), node({decorative: true}), node({enabled: false})];
  const found = detectAccessibility({route: '/profile', step: 4, nodes}).filter(f => f.signature.includes('unlabeled-control'));
  assert.equal(found.length, 1);
  const f = found[0]!;
  assert.equal(f.severity, 'low');
  assert.equal(f.signature, 'accessibility/unlabeled-control@/profile');
  assert.match(f.message, /^11 tappable controls on \/profile have no accessible label \(e\.g\. 9 buttons, 2 text fields\)$/);
  assert.doesNotMatch(f.message, /\[\d+,\d+\]/);
  const one = detectAccessibility({route: '/home', step: 1, nodes: [node({})]})[0]!;
  assert.equal(one.message, '1 tappable control on /home has no accessible label (e.g. 1 button)');
});

test('scenario usernames: the prompt run passes the accounts\' test usernames; the worker types them before local config', async () => {
  const plan = planPrompt(OWNER, project);
  const scenarios = scenariosForPlan(plan, repoScenarios('nepolive', 'staging-live'));
  const devices = [{id: 'emulator-5554', kind: 'emulator' as const, worker: 'mac-lab', label: 'a'}, {id: 'emulator-5556', kind: 'emulator' as const, worker: 'mac-lab', label: 'b'}];
  const bodies = promptRunJobBodies(plan, {projectId: project.id, runId: '11111111-2222-4333-8444-555555555555', devices, build: {jobId: '00000000-0000-4000-8000-00000000b011', sha256: 'a'.repeat(64), packageName: 'com.nepolive.nepo_live.dev', createdAt: null}, scenarios, seed: 7});
  const s = bodies.find(b => b.body.engine === 'mobile-scenario')!.body;
  assert.deepEqual(s.input.usernames, {user1: 'ta_w11_user1', user2: 'ta_w11_user2'});
  const sp = planScenarioJob(s.input, s.deviceId, 'staging-live');
  assert.deepEqual(sp.input.usernames, {user1: 'ta_w11_user1', user2: 'ta_w11_user2'});
  // Only each account's own staging test-account name is accepted.
  const base = {scenario: {}, devices: [{role: 'user1', deviceId: 'd1'}]};
  assert.equal(mobileScenarioInputSchema.safeParse({...base, usernames: {user1: 'real_person'}}).success, false);
  assert.equal(mobileScenarioInputSchema.safeParse({...base, usernames: {user1: 'ta_w11_user2'}}).success, false);
  assert.equal(mobileScenarioInputSchema.safeParse({...base, usernames: {user1: 'ta_w11_user1'}}).success, true);

  const roles = [{id: 'user1', account: 'user1', platform: 'android'}, {id: 'user2', account: 'user2', platform: 'android'}] as any;
  const secrets = scenarioSecrets(roles, {user1: {username: 'local_cfg'}}, sp.input.usernames);
  assert.equal(secrets('user1', 'username'), 'ta_w11_user1', 'input username before local config');
  assert.equal(secrets('user2', 'username'), 'ta_w11_user2', 'no local config needed');
  assert.equal(secrets('user2', 'password'), undefined, 'only usernames come from the input');
  assert.equal(scenarioSecrets(roles, {}, {user1: 'ta_w11_user2'})('user1', 'username'), undefined, 'a mismatched name is ignored');
  assert.equal(scenarioSecrets(roles, {}, {admin: 'ta_w11_admin'})('admin', 'username'), undefined, 'an account outside the scenario is never resolved');

  const fake = new FakeExploreDriver({start: '/search', screens: {'/search': {controls: [{label: 'Search', kind: 'textField'}]}}}, 'R1');
  const r = new DriverRoleRunner('user2', fake, new VirtualClock(), {secrets});
  const step = await r.runStep({action: 'type', target: {text: 'Search'}, text: '{{secret:user1.username}}'});
  assert.equal(step.ok, true, step.error);
  assert.equal(fake.typed.get('/search|Search'), 'ta_w11_user1');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FeatureMatcher, applyFeatureKnowledge, buildFeatureBrief, compareLimits, distillInventory, extractExpectations, featureCoverageDigest, featureKeywords,
  featureSurface, matchFeaturesToPrompt, normalizeStatus, observedLimits, parseInventoryLayout, planPrompt, renderNightlyDigestMarkdown, buildNightlyDigest,
  mobileExploreInputSchema, assertionSchema, type Assertion, type DigestFeatureRun, type FeatureCatalogue,
} from '../../packages/contracts/src/index.ts';
import {emptyMemory, exploreMemorySchema, mergeRun} from '../../packages/contracts/src/exploration-memory.ts';
import {FeatureTracker} from '../../packages/worker/src/engines/flutter/explore-features.ts';
import {GoalSteer} from '../../packages/worker/src/engines/flutter/explore-goals.ts';
import type {ExploreAction} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {exploreDirect} from '../../packages/worker/src/engines/flutter/explore-direct.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {CarryOver} from '../../packages/worker/src/engines/flutter/explore-memory.ts';
import {loadFeatureCatalogue} from '../../apps/coordinator/src/services/feature-knowledge.ts';
import {promptRunJobBodies} from '../../apps/coordinator/src/services/prompt-runs.ts';

/**
 * D-43: product feature inventory -> catalogue -> brief -> steering, coverage, finding wording. Everything here uses an
 * invented inventory for an invented app ("Pebble"); the real inventory is confidential and never in the repository.
 */

const INVENTORY = `Pebble — Feature Inventory
Prepared for review

 Development status                     Meaning
 Implemented                            Built and wired up.


1. Pebble posts and albums

Browse and share
                                                                                 Development
                           Feature and functionality
                                                                                    status

Open pebble feed — Browse pebble posts from friends.                           Implemented

Attach album photos — Add up to 6 photos to one pebble post.                   Implemented

Photo size check — Rejects album photos larger than 5 MB with a clear
                                                                               Implemented
message.

Caption length limit — Bounds captions to 280 characters.                      Platform support implemented
                                                                                 Development
                           Feature and functionality
                                                                                    status

Pick a cover frame — Pick the frame shown first on the album.                   Implemented; device check
                                                                               pending

                                                                               Platform support implemented; screen
Pin a pebble badge — Put a badge on an album.
                                                                               wiring still underway

Rank pebble feed — Orders the feed by a configured score.                      Implemented


2. Pebble calls and chat —
overview

                  Feature and functionality                           Development status

Start a voice call — Ring another member from the chat screen.  Implemented

Start a video call — Ring another member with camera on.        Implemented; activation depends on
                                                                configuration

Send a chat message — Write a text message to a member.         Implemented

Share a location pin — Send a map pin in the chat.              Partial — first screen only

Relay voice through the hub — Carries call audio through the    Implemented
hub server.


3. Arcade corner

List arcade games — Browse games in the arcade catalogue.       Development complete;
                                                                currently hidden

Spin the marble wheel — Play the wheel for prize marbles.       On hold

Join a pebble tournament — Enter a tournament bracket.          Halted — old code kept

Buy marbles in the shop — Purchase marbles for the arcade.      Development complete; rollout
                                                                pending



This inventory is invented for tests and lists no real product.
It spans more than one line on purpose.
`;

const FEATURE_MAP = [
  {id: 'posts', name: 'Pebble Posts & Albums', summary: 'Feed, albums, captions and covers.', routes: ['/feed', '/album*'], keyControls: ['Feed']},
  {id: 'chat-calls', name: 'Chat & Calls', summary: 'Chat messages and voice or video calls between members.', routes: ['/chat*', '/call*'], keyControls: ['Chat']},
  {id: 'arcade', name: 'Arcade', summary: 'Arcade games and marbles.', routes: ['/arcade*'], keyControls: ['Arcade']},
  {id: 'console', name: 'Admin console', summary: 'Operator console.', routes: ['/admin/*'], keyControls: []},
];
const SHA = 'a'.repeat(64);
const catalogue = (): FeatureCatalogue => distillInventory(parseInventoryLayout(INVENTORY), {project: 'pebble', sourceSha256: SHA, generatedAt: '2026-12-06T00:00:00Z', featureMap: FEATURE_MAP});
const byName = (c: FeatureCatalogue, name: string) => c.features.find(f => f.name === name)!;

test('layout parser: sections (wrapped headings), groups, wrapped rows, status above the row, page-break headers, trailing prose skipped', () => {
  const p = parseInventoryLayout(INVENTORY);
  assert.deepEqual(p.sections.map(s => [s.no, s.title]), [[1, 'Pebble posts and albums'], [2, 'Pebble calls and chat'], [3, 'Arcade corner']]);
  assert.equal(p.rows.length, 16);
  const size = p.rows.find(r => r.text.startsWith('Photo size check'))!;
  assert.equal(size.text, 'Photo size check — Rejects album photos larger than 5 MB with a clear message.');
  assert.equal(size.group, 'Browse and share');
  const badge = p.rows.find(r => r.text.startsWith('Pin a pebble badge'))!;
  assert.equal(badge.statusText, 'Platform support implemented; screen wiring still underway');
  assert.equal(p.rows.find(r => r.text.startsWith('Pick a cover'))!.statusText, 'Implemented; device check pending');
  assert.equal(p.rows.find(r => r.text.startsWith('Relay voice'))!.text, 'Relay voice through the hub — Carries call audio through the hub server.');
  assert.ok(p.skipped.some(s => s.text.startsWith('This inventory is invented')), 'a prose paragraph is not a row or a group');
});

test('status normalisation: enum, gating and activation', () => {
  const cases: [string, string, string, boolean][] = [
    ['Implemented', 'implemented', 'active', false],
    ['Implemented; device check pending', 'implemented', 'active', false],
    ['Implemented; activation depends on configuration', 'implemented', 'may-be-active', true],
    ['Implemented; provider sign-off pending', 'implemented', 'may-be-active', true],
    ['Developed; activation awaits a review', 'implemented', 'may-be-active', true],
    ['Implemented — basic controls; export not fully wired', 'implemented', 'incomplete', false],
    ['Platform support implemented', 'platform-support', 'may-be-active', false],
    ['Development complete; rollout pending', 'rollout-pending', 'may-be-active', false],
    ['Development complete; currently hidden', 'hidden', 'inactive', false],
    ['Partial — first screen only', 'partial', 'incomplete', false],
    ['In progress', 'in-progress', 'incomplete', false],
    ['On hold', 'on-hold', 'inactive', false],
    ['Halted — old code kept', 'halted', 'inactive', false],
    ['Verified on 1 May 2026', 'implemented', 'active', false],
  ];
  for (const [text, status, activation, gated] of cases) {
    const n = normalizeStatus(text);
    assert.deepEqual([n.status, n.activation, n.gated], [status, activation, gated], text);
  }
});

test('distiller: ids, areas (Feature Map vocabulary or rules), surface, keywords, machine-checkable expectations', () => {
  const c = catalogue();
  assert.equal(c.features.length, 16);
  assert.equal(new Set(c.features.map(f => f.id)).size, 16);
  const call = byName(c, 'Start a voice call');
  assert.equal(call.id, '02-start-a-voice-call');
  assert.equal(call.area, 'chat-calls');
  assert.equal(call.surface, 'app');
  assert.deepEqual(call.keywords, ['voice call', 'voice', 'call']);
  assert.equal(byName(c, 'List arcade games').area, 'arcade');
  assert.equal(byName(c, 'List arcade games').active, false);
  assert.equal(byName(c, 'Rank pebble feed').surface, 'service');
  assert.equal(byName(c, 'Relay voice through the hub').surface, 'service');
  assert.deepEqual(byName(c, 'Attach album photos').keywords, ['album photo', 'album', 'photo']);
  assert.deepEqual(byName(c, 'Photo size check').expectations.map(e => [e.kind, e.value, e.unit, e.checkable]), [['max-size', 5 * 1024 * 1024, 'bytes', true]]);
  assert.deepEqual(byName(c, 'Caption length limit').expectations.map(e => [e.kind, e.value]), [['max-length', 280]]);
  assert.deepEqual(byName(c, 'Attach album photos').expectations.map(e => [e.kind, e.value, e.unit]), [['max-count', 6, 'photos']]);
  assert.deepEqual(extractExpectations('Gives a host 30 seconds to return; images up to 2048 px.').map(e => [e.kind, e.value]), [['max-dimension', 2048], ['duration', 30]]);
  const ruled = distillInventory(parseInventoryLayout(INVENTORY), {project: 'pebble', sourceSha256: SHA, featureMap: FEATURE_MAP,
    areaRules: [{section: 'calls', feature: 'location', area: 'posts'}, {section: 'Arcade', area: null}]});
  assert.equal(ruled.features.find(f => f.name === 'Share a location pin')!.area, 'posts', 'a feature rule wins');
  assert.equal(ruled.features.find(f => f.name === 'Spin the marble wheel')!.area, null, 'a section rule can say "no area"');
  assert.equal(featureSurface('Guest login', 'Lets a visitor look around.'), 'app');
  assert.deepEqual(featureKeywords('Buy marbles in the shop', '', {marble: ['coins']}), ['marble', 'shop', 'coin']);
});

test('prompt planner: "calling" meets the call features; their area joins the plan; inactive ones are listed, never targeted', () => {
  const c = catalogue();
  const matched = matchFeaturesToPrompt('Test the calling feature', c.features);
  assert.deepEqual(matched.map(f => f.name).sort(), ['Start a video call', 'Start a voice call']);
  const project = {name: 'pebble', config: {featureMap: FEATURE_MAP, targets: [], environments: [{name: 'local', kind: 'local'}]}};
  const plan = planPrompt('Test the calling feature on the app', project, {platformHint: 'android'});
  const {plan: withFeatures, brief} = applyFeatureKnowledge(plan, c, FEATURE_MAP);
  assert.ok(withFeatures.areas.some(a => a.id === 'chat-calls'), JSON.stringify(withFeatures.areas));
  assert.deepEqual(brief.features.filter(f => f.target).map(f => f.name).sort(), ['Start a video call', 'Start a voice call'], 'service rows are not app targets');
  assert.ok(brief.features.every(f => f.activation !== 'inactive'));
  assert.ok(brief.inactive.some(f => f.name === 'List arcade games'));
  assert.ok(brief.features.find(f => f.name === 'Start a voice call')!.behaviour?.startsWith('Ring another member'));
  assert.ok(withFeatures.reasons.some(r => /^Features: 2 matched/.test(r)), withFeatures.reasons.join(' | '));
  assert.deepEqual(withFeatures.features, {matched: 2, inScope: brief.features.length, inactive: 0});
  assert.ok(mobileExploreInputSchema.safeParse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'b'.repeat(64), featureBrief: brief}).success);
  // No prompt words: every active app feature of the areas, the least reached first; web-only areas left out.
  const general = buildFeatureBrief(c, {excludeAreas: ['console'], reachCounts: {'01-open-pebble-feed': 5}});
  assert.equal(general.features.at(-1)!.id, '01-open-pebble-feed');
  assert.ok(general.features.every(f => f.surface !== 'service' || f.expectations?.length), 'service rows only for their checkable limits');
  // The prompt run's jobs carry the brief.
  const bodies = promptRunJobBodies({...withFeatures, roles: ['user1'], usernames: {}, environmentKind: 'local'} as any,
    {projectId: 'p', runId: '00000000-0000-4000-8000-000000000009', devices: [{id: 'emulator-5554', kind: 'emulator', worker: null, label: 'x'}],
      build: {jobId: 'j', sha256: 's', packageName: 'internal.testingagent.pilot', createdAt: null}, scenarios: [], seed: 1, featureBrief: brief});
  assert.deepEqual(bodies[0]!.body.input.featureBrief, brief);
});

let n = 0;
const act = (label: string, over: Partial<ExploreAction> = {}): ExploreAction => {
  n++;
  return {id: `a${n}`, controlKey: `button:${label}`, kind: 'button', label, hint: '', identifier: '', obscured: false, focused: false, enabled: true,
    box: {left: 0, top: n * 50, right: 100, bottom: n * 50 + 48}, center: [50, n * 50 + 24], ...over} as ExploreAction;
};
const finding = (title: string, location: string, over: Partial<Assertion> = {}): Assertion =>
  ({probe: {surface: 'android', location, deviceProfile: 'phone', defectClass: 'dead-control'}, status: 'failed', severity: 'P2', signature: title, title, ...over});

test('matcher and tracker: steering weights, coverage, inactive-by-design findings kept out, feature on each finding, limit contradictions', () => {
  const c = catalogue();
  const brief = buildFeatureBrief(c, {excludeAreas: ['console']});
  const m = new FeatureMatcher(brief);
  assert.equal(m.best(['Voice call'])!.entry.name, 'Start a voice call');
  assert.equal(m.inactiveByDesign(['Arcade games'])!.entry.name, 'List arcade games');
  assert.equal(m.inactiveByDesign(['Album photos']), undefined);

  const t = FeatureTracker.from(brief)!;
  t.setHistory({features: {'02-send-a-chat-message': {reachedRuns: 2, exercisedRuns: 1, routes: ['/chat']}}});
  const voice = act('Voice call'), arcade = act('Arcade games'), message = act('Chat message'), caption = act('Ana shared 12 photos from the lake trip today');
  assert.deepEqual(t.steer(voice), {score: 7, blocked: false, featureId: '02-start-a-voice-call'}, 'never reached by any run: first');
  assert.equal(t.steer(message).score, 6, 'reached by an earlier run, not by this one');
  assert.deepEqual(t.steer(arcade), {score: 0, blocked: true});
  assert.equal(t.steer(caption).score, 0, 'feed content never names a feature');
  t.observe('/chat', [voice, message, arcade], ['Voice call', 'Chat message']);
  assert.equal(t.steer(voice).score, 5, 'reached, not exercised');
  t.acted('/chat', voice);
  assert.equal(t.steer(voice).score, 0, 'exercised: steering moves on');

  // A counter that says 140 while the inventory says 280 is a contradiction; the size message that agrees is consistent.
  t.observe('/album/new', [act('Album photos'), act('Caption')], ['0/140', 'Photos must be under 5 MB', 'Caption']);
  const contradictions = t.contradictionFindings('phone');
  assert.equal(contradictions.length, 1);
  assert.match(contradictions[0]!.title!, /states a limit of 140 characters, the product inventory expects 280 characters \(Caption length limit\)/);
  assert.equal(contradictions[0]!.feature!.expected, 'Bounds captions to 280 characters.');
  assert.ok(assertionSchema.safeParse(contradictions[0]).success);

  const kept = t.applyToFindings([
    finding('Tapping "Arcade games" does nothing', '/home'),
    finding('Crash on the arcade games list', '/arcade-games', {severity: 'P0', probe: {surface: 'android', location: '/arcade-games', deviceProfile: 'phone', defectClass: 'app-crash'}}),
    finding('a button does nothing', '/chat'),
    finding('Voice call button does nothing', '/call'),
  ]);
  assert.deepEqual(kept.map(a => a.title), ['Crash on the arcade games list', 'a button does nothing', 'Voice call button does nothing'], 'P0 crashes are still filed');
  assert.deepEqual(kept[2]!.feature, {id: '02-start-a-voice-call', name: 'Start a voice call', status: 'implemented', expected: 'Ring another member from the chat screen.', matchedBy: 'text'});
  assert.equal(kept[1]!.feature?.matchedBy, 'route', 'masked label: the feature seen most on the route');
  const cov = t.coverage();
  assert.equal(cov.inactiveByDesign.length, 1);
  assert.equal(cov.inactiveByDesign[0]!.feature, 'List arcade games');
  assert.ok(cov.reached >= 3 && cov.exercised === 1 && cov.notReached === cov.inScope - cov.reached);
  assert.equal(cov.features.find(f => f.id === '02-start-a-voice-call')!.state, 'exercised');
  assert.deepEqual(cov.expectationChecks, {checked: 2, consistent: 1, contradictions: 1});
  assert.match(cov.line, /^feature coverage: \d+ of \d+ active feature\(s\) in scope reached, 1 exercised/);
  const contrib = t.contribution();
  assert.deepEqual(contrib.exercised, ['02-start-a-voice-call']);
  assert.ok(contrib.pending.includes('02-send-a-chat-message') && !contrib.pending.includes('02-start-a-voice-call'));
  assert.deepEqual(contrib.reached['02-start-a-voice-call'], ['/chat']);
  assert.deepEqual(observedLimits(['Max 10 MB', 'up to 9 photos', '12/300', 'No larger than 4096 px']).map(l => [l.kind, l.value]),
    [['max-size', 10 * 1024 * 1024], ['max-count', 9], ['max-length', 300], ['max-dimension', 4096]]);
  assert.deepEqual(compareLimits(observedLimits(['up to 9 photos']), brief.features).map(x => [x.consistent, x.expected.value]), [[false, 6]]);
});

test('goal steering: active, not yet exercised features first; inactive-by-design controls are never picked', () => {
  const brief = buildFeatureBrief(catalogue(), {text: 'calling', excludeAreas: ['console']});
  const tracker = FeatureTracker.from(brief)!;
  const g = GoalSteer.from({goals: [], features: tracker})!;
  assert.ok(g, 'a brief alone turns steering on');
  const arcade = act('Arcade games'), voice = act('Voice call'), other = act('Settings');
  const pick = g.pick({stateId: 's1', route: '/home', actions: [arcade, other, voice], labels: ['Arcade games', 'Settings', 'Voice call']});
  assert.equal(pick?.target.label, 'Voice call');
  assert.equal(pick?.tier, 'feature');
  assert.match(pick!.reason, /^\[goal feature 02-start-a-voice-call\] tap "Voice call"/);
  tracker.acted('/home', voice);
  assert.equal(g.pick({stateId: 's1', route: '/home', actions: [arcade, other], labels: []}), undefined, 'never the arcade (hidden)');
  assert.equal(g.coverage().featureSteps, 1);
});

test('exploration memory: pending features lead the next targets; memories without features still load', () => {
  const k = (s: string) => s.length === 1 ? s.repeat(32) : createHash('sha256').update(s).digest('hex').slice(0, 32);
  const route = (over: any = {}) => ({seen: [], tried: [], slotsTried: [], slotOf: {}, edges: {}, dead: [], errors: [], ...over});
  const contribution = {steps: 5, startRoute: '/home', routes: {
    '/home': route({seen: [k('tap:Chat'), k('b')], tried: [k('tap:Chat'), k('b')], edges: {[k('tap:Chat')]: ['/chat'], [k('b')]: ['/settings']}}),
    '/chat': route({seen: [k('tap:Call')], tried: [k('tap:Call')], edges: {[k('tap:Call')]: ['/call']}}),
    '/call': route({seen: [k('d')], tried: [k('d')]}),
    '/settings': route({seen: [k('e'), k('f')], tried: [k('e')], edges: {[k('e')]: ['/settings/lang']}}),
    '/settings/lang': route({seen: [k('9'), k('8')], tried: []}),
  }, features: {reached: {'02-start-a-video-call': ['/call'], '02-start-a-voice-call': ['/call']}, exercised: ['02-start-a-voice-call'], pending: ['02-start-a-video-call', '02-send-a-chat-message']}};
  const merged = mergeRun(emptyMemory(), '00000000-0000-4000-8000-000000000001', contribution);
  assert.equal(merged.targets[0]!.route, '/call', 'the route where a pending feature was seen comes first');
  assert.ok(merged.targets.some(t => t.route === '/settings/lang'), 'then the deepest unfinished templates');
  assert.deepEqual(merged.features!['02-start-a-video-call'], {reachedRuns: 1, exercisedRuns: 0, routes: ['/call']});
  assert.deepEqual(merged.features!['02-start-a-voice-call'], {reachedRuns: 1, exercisedRuns: 1, routes: ['/call']});
  assert.deepEqual(merged.pendingFeatures, ['02-start-a-video-call', '02-send-a-chat-message']);
  assert.ok(exploreMemorySchema.safeParse(merged).success);
  assert.ok(exploreMemorySchema.safeParse({version: 1, routes: {}, runs: [], targets: []}).success, 'an old memory without features');
  // The walker follows the feature target even though /call has no untried control left.
  const carry = new CarryOver(merged);
  assert.equal(carry.targetHop('/home', ['tap:Other', 'tap:Chat'], new Set()), 'tap:Chat');
  assert.equal(carry.targetHop('/chat', ['tap:Call'], new Set()), 'tap:Call');
  assert.equal(new CarryOver({...merged, pendingFeatures: []}).targetHop('/chat', ['tap:Call'], new Set()), undefined, 'without the pending feature /call is finished');
  const again = mergeRun(merged, '00000000-0000-4000-8000-000000000002', {steps: 1, routes: {'/home': route()}});
  assert.deepEqual(again.features, merged.features, 'a run without a brief leaves feature memory alone');
});

test('digest: feature coverage section and coverage gaps listed once (the window in which they cross N runs)', () => {
  const day = (d: number) => `2026-12-0${d}T02:00:00.000Z`;
  const run = (d: number, state: 'not-reached' | 'reached' = 'not-reached'): DigestFeatureRun => ({jobId: `j${d}`, at: day(d), coverage: {
    features: [{id: 'f-hidden-entry', name: 'Open the pebble map', area: 'posts', activation: 'active', gapEligible: true, state},
      {id: 'f-feed', name: 'Open pebble feed', area: 'posts', activation: 'active', gapEligible: true, state: 'exercised'}],
    inactiveByDesign: d === 3 ? [{featureId: 'x', feature: 'List arcade games', status: 'hidden', title: 't', route: '/arcade'}] : [],
    expectationChecks: {checked: 1, consistent: 0, contradictions: 1}}});
  const history = [run(1), run(2), run(3)];
  const third = featureCoverageDigest([run(3)], history, Date.parse('2026-12-03T00:00:00Z'), 3)!;
  assert.deepEqual(third.gaps.map(g => [g.name, g.runs]), [['Open the pebble map', 3]]);
  assert.equal(third.inactiveByDesign, 1);
  const fourth = featureCoverageDigest([run(4)], [...history, run(4)], Date.parse('2026-12-04T00:00:00Z'), 3)!;
  assert.deepEqual(fourth.gaps, [], 'reported once');
  const reachedLater = featureCoverageDigest([run(3, 'reached')], [run(1), run(2), run(3, 'reached')], Date.parse('2026-12-03T00:00:00Z'), 3)!;
  assert.deepEqual(reachedLater.gaps, [], 'reached in any run: not a gap');
  assert.equal(featureCoverageDigest([], history, 0), null);
  const d = buildNightlyDigest({generatedAt: day(3), sinceIso: '2026-12-03T00:00:00Z', untilIso: day(3), environments: ['staging-live'],
    runs: {total: 1, passed: 1, failed: 0, blocked: 0, devices: 1}, incidents: [], features: third});
  const md = renderNightlyDigestMarkdown(d, (k, id) => `https://x/#${k}/${id}`);
  assert.match(md, /## Feature coverage/);
  assert.match(md, /Active features in scope: 2; reached 1, exercised 1, not reached 1\./);
  assert.match(md, /### Coverage gaps: not found in the app/);
  assert.match(md, /- Open the pebble map \(posts\): not found in 3 run\(s\)/);
  assert.match(md, /1 finding\(s\) on features that are inactive by design/);
});

test('coordinator: the catalogue loads from the knowledge directory; missing or invalid = none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd43-knowledge-'));
  assert.equal(loadFeatureCatalogue('pebble', dir), undefined);
  assert.equal(loadFeatureCatalogue('pebble'), undefined, 'unit tests never read the host catalogue');
  fs.mkdirSync(path.join(dir, 'pebble'));
  fs.writeFileSync(path.join(dir, 'pebble', 'features.json'), '{"schema":"wrong"}');
  assert.equal(loadFeatureCatalogue('pebble', dir), undefined);
  fs.writeFileSync(path.join(dir, 'pebble', 'features.json'), JSON.stringify(catalogue()));
  assert.equal(loadFeatureCatalogue('pebble', dir)!.features.length, 16);
  assert.equal(loadFeatureCatalogue('../etc', dir), undefined);
});

test('end to end (fake app): the brief steers to the call feature, records coverage and never opens the hidden arcade', async () => {
  const brief = buildFeatureBrief(catalogue(), {text: 'Test the calling feature', excludeAreas: ['console']});
  const app: FakeApp = {start: '/home', screens: {
    '/home': {controls: [{label: 'Arcade games', to: '/arcade-games'}, {label: 'Profile', to: '/profile'}, {label: 'Settings', to: '/settings'}, {label: 'Chat', to: '/chat'}]},
    '/arcade-games': {controls: [{label: 'Play', to: '/arcade-games'}]},
    '/profile': {controls: [{label: 'Edit', to: '/profile'}]},
    '/settings': {controls: [{label: 'Language', to: '/settings'}]},
    '/chat': {controls: [{label: 'Voice call', to: '/call'}, {label: 'Video call', to: '/call'}]},
    '/call': {controls: [{label: 'End', to: '/chat'}]},
  }};
  const r = await exploreDirect({driver: new FakeExploreDriver(app, 'F1'), profile: 'w10', seed: 1, maxSteps: 10, maxMinutes: 1,
    outDir: fs.mkdtempSync(path.join(os.tmpdir(), 'd43-e2e-')), featureBrief: brief});
  assert.ok(r.tapRoutes.includes('/call'), r.tapRoutes.join(','));
  assert.ok(!r.tapRoutes.includes('/arcade-games'), 'the hidden arcade is never steered to');
  const cov = r.featureCoverage!;
  assert.ok(cov.features.filter(f => f.state === 'exercised').length >= 1, JSON.stringify(cov.features));
  assert.equal(cov.inScope, brief.features.length);
});

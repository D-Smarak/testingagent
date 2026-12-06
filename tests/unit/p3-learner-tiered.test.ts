import test from 'node:test';
import assert from 'node:assert/strict';
import {actionPriority, RELAUNCH_COOLDOWN_STEPS, ScreenGraph, type ExploreAction, type ExploreStepAction} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {abstractActionKey, tieredActionKey} from '../../packages/worker/src/engines/flutter/explore-learn.ts';
import {learnerOptions} from '../../packages/worker/src/engines/flutter/explore-core.ts';
import {flutterExplorerConfigSchema} from '../../packages/contracts/src/index.ts';
import {I6_ARMS} from '../../scripts/x10/nepolive.ts';
import {mobileExploreInputSchema} from '../../packages/contracts/src/index.ts';

const screen = {width: 720, height: 1280};
const ctl = (id: string, label: string, center: [number, number], kind: ExploreAction['kind'] = 'button'): ExploreAction => ({
  id, controlKey: `${kind}:${label.toLowerCase()}`, kind, label, hint: '', identifier: '', obscured: false, focused: false, enabled: true,
  box: {left: center[0] - 40, top: center[1] - 40, right: center[0] + 40, bottom: center[1] + 40}, center,
});
const tap = (a: ExploreAction): ExploreStepAction => ({kind: 'tap', actionId: a.id, label: a.label, center: a.center});
const pick = (opts: Parameters<ScreenGraph['pickRuleAction']>[0]) => opts;

test('(b) a stall relaunch resets the stall count and cools down before the next one', () => {
  const g = new ScreenGraph();
  const actions = [ctl('a0', 'Only', [100, 300])];
  g.observe('/x', 's1', actions, false, 0);
  g.recordTransition('s1', 's1', '/x', 'button:only', 'Only', 'tap', false, 0);
  g.states.get('s1')!.scrolledDown = true;
  g.stepsSinceNewState = 8;
  const args = (step: number) => pick({stateId: 's1', route: '/x', actions, screenHeight: 1280, imeShown: false, step});
  assert.equal(g.pickRuleAction(args(20)).action.kind, 'relaunch');
  assert.equal(g.stepsSinceNewState, 0, 'the relaunch resets the stall count');
  assert.equal(g.lastRelaunchStep, 20);
  // Right after the restart the stall count is low: the old fallback was Back, which on the start screen only leaves
  // the app or trips the no-navigation-trap invariant. During the cooldown it is a scroll up.
  assert.deepEqual(g.pickRuleAction(args(21)).action, {kind: 'scroll', direction: 'UP'});
  g.stepsSinceNewState = 8;
  const cooling = g.pickRuleAction(args(20 + RELAUNCH_COOLDOWN_STEPS - 1));
  assert.deepEqual(cooling.action, {kind: 'scroll', direction: 'UP'});
  assert.match(cooling.reason, /cooling down/);
  assert.equal(g.pickRuleAction(args(20 + RELAUNCH_COOLDOWN_STEPS)).action.kind, 'relaunch');
  // Untried controls still come first during the cooldown (it only replaces the last-resort moves).
  const fresh = [...actions, ctl('a1', 'New', [100, 500])];
  g.observe('/x', 's1', fresh, false, 33);
  assert.equal(g.pickRuleAction({...args(33), actions: fresh}).action.kind, 'tap');
  // Before any relaunch the fallback is still Back.
  const g2 = new ScreenGraph();
  g2.observe('/x', 's1', actions, false, 0);
  g2.recordTransition('s1', 's1', '/x', 'button:only', 'Only', 'tap', false, 0);
  g2.states.get('s1')!.scrolledDown = true;
  assert.equal(g2.pickRuleAction(args(3)).action.kind, 'back');
});

test('(c) BFS only counts untried keys the target state showed on its latest visit (no ping-pong to invisible frontiers)', () => {
  const g = new ScreenGraph();
  const back = ctl('b', 'Back', [40, 60]);
  const user = ctl('u', 'Bikash Thapa', [200, 400], 'tap');
  const below = ctl('f', 'Follow', [200, 1200]);
  // Post state: first visit (scrolled) showed a control that is not on screen any more.
  g.observe('/home/post/1', 'post', [back, user, below], false, 0);
  g.observe('/home/post/1', 'post', [back, user], false, 1);
  g.observe('/discover/user/1', 'user', [back], false, 2);
  g.recordTransition('post', 'user', '/home/post/1', user.controlKey, user.label, 'tap', true, 1);
  g.recordTransition('post', 'post', '/home/post/1', back.controlKey, back.label, 'tap', false, 1);
  g.recordTransition('user', 'post', '/discover/user/1', back.controlKey, back.label, 'tap', true, 2);
  assert.ok(g.states.get('post')!.actionKeys.includes(below.controlKey), 'the union still lists it (reports keep it)');
  assert.equal(g.nextActionTowardFrontier('user'), undefined, 'the only untried key of `post` is not visible there now');
  // Once it is visible again, it is a real frontier.
  g.observe('/home/post/1', 'post', [back, user, below], false, 3);
  assert.equal(g.nextActionTowardFrontier('user'), back.controlKey);
});

test('(a) tiered keys carry no label text: kind, rule role and a coarse screen cell', () => {
  const p1 = ctl('p1', 'AG Rain in the valley #monsoon 0 0', [360, 500], 'tap');
  const p2 = ctl('p2', 'CR Tour dates soon #music 0 0', [370, 510], 'tap');
  const nav = ctl('n', 'Discover Tab 2 of 5', [232, 1228]);
  const k1 = tieredActionKey('/home', tap(p1), p1, screen);
  assert.equal(k1, tieredActionKey('/home', tap(p2), p2, screen), 'two post cards in the same cell are one key');
  assert.ok(!/rain|monsoon|valley/i.test(k1));
  assert.match(tieredActionKey('/home', tap(nav), nav, screen), /\|nav\|c1r7$/);
  assert.notEqual(abstractActionKey('/home', tap(p1), p1), abstractActionKey('/home', tap(p2), p2), 'the plain key is unchanged (keeps label text)');
  assert.equal(tieredActionKey('/home', {kind: 'scroll', direction: 'DOWN'}, undefined, screen), abstractActionKey('/home', {kind: 'scroll', direction: 'DOWN'}));
});

test('(a) tiered candidates stay inside the rule pick tier; non-tap rule picks are never overridden; plain mode unchanged', () => {
  const navDiscover = ctl('n2', 'button@(232,1228)', [232, 1228]);
  const navShop = ctl('n3', 'button@(368,1228)', [368, 1228]);
  const post = ctl('p', 'AG Rain in the valley', [360, 500], 'tap');
  const cta = ctl('c', 'Search', [600, 100]);
  const actions = [navDiscover, navShop, post, cta];
  const rulePick = {action: tap(navDiscover), reason: 'Rule frontier: tap untried button'};
  assert.equal(actionPriority(navDiscover, screen.height, new Set()), actionPriority(navShop, screen.height, new Set()));
  const tiered = learnerOptions({tiered: true, route: '/home', actions, rulePick, ruleControl: navDiscover, tried: new Set(), triedOnRoute: new Set(), screen});
  assert.deepEqual(tiered.options.map(o => o.control?.id), ['n2', 'n3'], 'only the other bottom-nav tab competes');
  const plain = learnerOptions({tiered: false, route: '/home', actions, rulePick, ruleControl: navDiscover, tried: new Set(), triedOnRoute: new Set(), screen});
  assert.deepEqual(plain.options.map(o => o.control?.id), ['n2', 'n3', 'p', 'c']);
  assert.equal(plain.keyOf(plain.options[2]), abstractActionKey('/home', tap(post), post));
  // A route-tried control is a different tier (priority +100) from an untried one of the same role.
  const tierTried = learnerOptions({tiered: true, route: '/home', actions, rulePick, ruleControl: navDiscover, tried: new Set(), triedOnRoute: new Set([navShop.controlKey]), screen});
  assert.deepEqual(tierTried.options.map(o => o.control?.id), ['n2']);
  for (const action of [{kind: 'tap', actionId: 'x', label: 'Back', center: [40, 60]}, {kind: 'scroll', direction: 'DOWN'}, {kind: 'relaunch'}] as ExploreStepAction[]) {
    const reason = action.kind === 'tap' ? 'Rule BFS: move toward unvisited frontier via "Back"' : 'rule';
    const back = action.kind === 'tap' ? ctl('x', 'Back', [40, 60]) : undefined;
    const r = learnerOptions({tiered: true, route: '/home', actions: back ? [...actions, back] : actions, rulePick: {action, reason}, ruleControl: back,
      tried: new Set(back ? [back.controlKey] : []), triedOnRoute: new Set(), screen});
    assert.equal(r.options.length, 1, `${action.kind}: a BFS hop / scroll / relaunch stays the rule's`);
  }
});

test('(a) the contract accepts learning: tiered next to the booleans; I6 on NepoLive measures three arms with separate stores', () => {
  assert.equal(flutterExplorerConfigSchema.parse({learning: 'tiered'}).learning, 'tiered');
  assert.equal(flutterExplorerConfigSchema.parse({learning: true}).learning, true);
  assert.equal(flutterExplorerConfigSchema.parse({}).learning, false);
  assert.equal(flutterExplorerConfigSchema.safeParse({learning: 'always'}).success, false);
  // D-43: the arms are per-job overrides of coordinator jobs (scripts/x10/nepolive.ts), not packet options.
  const arms = I6_ARMS('w10-i6-run');
  assert.deepEqual(arms.map(a => a.name), ['learner-off', 'learner-on', 'learner-tiered']);
  assert.deepEqual(arms.map(a => a.w10Arm?.learning), [false, true, 'tiered']);
  assert.deepEqual(arms.map(a => a.w10Arm?.learnerStore), [undefined, 'w10-i6-run', 'w10-i6-run'], 'each learning arm has its own store; the tiered store is suffixed');
  for (const a of arms) assert.equal(mobileExploreInputSchema.safeParse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: '0'.repeat(64), w10Arm: a.w10Arm}).success, true, a.name);
});

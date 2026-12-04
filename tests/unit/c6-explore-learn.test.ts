import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseVmServiceAnnouncement} from '../../packages/worker/src/android/flutter-bridge.ts';
import {abstractActionKey, ActionValueLearner, BEHAVIOUR_ARMS, BehaviourOptimizer, humanSwipePath, humanTapPoint, LearnStore, stepReward} from '../../packages/worker/src/engines/flutter/explore-learn.ts';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ta-learn-')), 'learn.json');
test('VM service announcement accepts the Dart line and the companion TA_VM_SERVICE line, newest wins', () => {
  const log = 'The Dart VM service is listening on http://127.0.0.1:41234/abcDEF12=/\n...\nTA_VM_SERVICE http://127.0.0.1:50111/Zz9_-xyz/\n';
  assert.deepEqual(parseVmServiceAnnouncement(log), {port: 50111, auth: 'Zz9_-xyz'});
  assert.equal(parseVmServiceAnnouncement('TA_VM_SERVICE http://10.0.0.2:50111/abcd/'), undefined, 'non-loopback URIs are ignored');
});

test('reward prefers new routes and findings, penalises no-op and leaving the app', () => {
  const base = {newState: false, newRoute: false, changed: true, newFindings: 0};
  assert.ok(stepReward({...base, newRoute: true, newState: true}) > stepReward({...base, newState: true}));
  assert.ok(stepReward({...base, newFindings: 1}) > stepReward({...base, newState: true}));
  assert.ok(stepReward({...base, changed: false}) < 0);
  assert.ok(stepReward({...base, leftApp: true}) < stepReward(base));
});

test('abstract action keys ignore coordinates and ids but keep route, kind and label tokens', () => {
  const a = abstractActionKey('/product/123', {kind: 'tap', actionId: 'x1', label: 'Add to cart', center: [10, 20]}, {kind: 'button', label: 'Add to cart', hint: '', identifier: ''});
  const b = abstractActionKey('/product/999', {kind: 'tap', actionId: 'y9', label: 'Add to cart', center: [400, 900]}, {kind: 'button', label: 'Add to cart', hint: '', identifier: ''});
  assert.equal(a, b);
  assert.notEqual(a, abstractActionKey('/product/1', {kind: 'scroll', direction: 'DOWN'}));
});

test('unlabeled controls keep distinct learner keys by position (P3 1204: one dead icon must not poison the nav tabs)', () => {
  const icon = (x: number, y: number) => abstractActionKey('/home',
    {kind: 'tap', actionId: `a${x}`, label: `button@(${x},${y})`, center: [x, y]},
    {kind: 'button', label: `button@(${x},${y})`, hint: '', identifier: ''});
  // The P3 trace: step 6 tapped the dead icon at (96,1228); step 7's rule pick was the Discover tab at (232,1228).
  assert.notEqual(icon(96, 1228), icon(232, 1228));
  assert.equal(icon(96, 1228), icon(90, 1230), 'same 40 px bucket, same control across runs');
  const empty = (x: number) => abstractActionKey('/home', {kind: 'tap', actionId: 'e', label: '', center: [x, 1228]}, {kind: 'button', label: '', hint: '', identifier: ''});
  assert.notEqual(empty(96), empty(232));
  // Labelled controls are unchanged: coordinates still do not matter.
  assert.equal(abstractActionKey('/home', {kind: 'tap', actionId: 'x', label: 'Shop Tab 3 of 5', center: [400, 1228]}, {kind: 'button', label: 'Shop Tab 3 of 5', hint: '', identifier: ''}),
    abstractActionKey('/home', {kind: 'tap', actionId: 'y', label: 'Shop Tab 3 of 5', center: [1, 2]}, {kind: 'button', label: 'Shop Tab 3 of 5', hint: '', identifier: ''}));
});

test('with distinct positional keys the learner defers to the rule pick after a dead neighbouring icon', () => {
  const learner = new ActionValueLearner(LearnStore.inMemory());
  const opt = (x: number, label: string) => ({x, label, key: abstractActionKey('/home', {kind: 'tap', actionId: label, label, center: [x, label.startsWith('button@') ? 1228 : 600]},
    {kind: label.startsWith('button@') ? 'button' : 'tap', label, hint: '', identifier: ''})});
  learner.observe(opt(96, 'button@(96,1228)').key, stepReward({newState: false, newRoute: false, changed: false, newFindings: 0}));
  const rulePick = opt(232, 'button@(232,1228)');
  const {best} = learner.rank([rulePick, opt(0, 'AG Rain in the valley #monsoon')], o => o.key);
  assert.equal(best, rulePick, 'both unseen: the tie keeps the rule order');
});

test('action learner converges to the rewarding action and persists across runs with decay', () => {
  const file = tmp();
  const store = new LearnStore(file);
  const learner = new ActionValueLearner(store);
  for (let i = 0; i < 30; i++) {
    const {best} = learner.rank(['good', 'bad'], k => k);
    learner.observe(best!, best === 'good' ? 2 : -0.25);
  }
  assert.equal(learner.rank(['bad', 'good'], k => k).best, 'good');
  store.save();
  const again = new LearnStore(file);
  assert.equal(again.data.runs, 2);
  assert.ok(again.data.actions.good.n < store.data.actions.good.n + 1, 'evidence decays between runs');
  assert.equal(new ActionValueLearner(again).rank(['bad', 'good'], k => k).best, 'good');
  assert.ok(new ActionValueLearner(again).score('never-seen') > 0, 'unseen actions keep an optimistic prior');
});

test('behaviour optimizer tries every arm, then prefers the fastest effective timing', () => {
  let seed = 1;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const opt = new BehaviourOptimizer(new LearnStore(tmp()), rand);
  const seen = new Set<number>();
  for (let i = 0; i < 80; i++) {
    const p = opt.choose();
    seen.add(p.thinkMs);
    // Simulated app: reacts unless the settle wait is the shortest; time costs reward.
    opt.observe(p, {newState: false, newRoute: false, newFindings: 0, changed: p.settleMs > 350, elapsedMs: p.thinkMs + p.settleMs});
  }
  assert.equal(seen.size, BEHAVIOUR_ARMS.thinkMs.length);
  const best = opt.best();
  assert.equal(best.thinkMs, 250);
  assert.equal(best.settleMs, 700);
});

test('human gestures stay inside the target and produce eased, timed swipe paths', () => {
  const box = {left: 100, top: 200, right: 300, bottom: 260};
  for (let i = 0; i < 200; i++) {
    const [x, y] = humanTapPoint(box, [200, 230]);
    assert.ok(x > box.left && x < box.right && y > box.top && y < box.bottom);
  }
  const path = humanSwipePath([500, 1600], [500, 600], 320, () => 0.5);
  assert.deepEqual(path[0].slice(0, 2), [500, 1600]);
  assert.deepEqual(path.at(-1)!.slice(0, 2).map(Math.round), [500, 600]);
  assert.ok(Math.abs(path.slice(1).reduce((a, p) => a + p[2], 0) - 320) < 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {root} from '../../packages/worker/src/config.ts';
import {humanTapPoint} from '../../packages/worker/src/engines/flutter/explore-learn.ts';
import {stagingTouchPlan} from '../../packages/worker/src/engines/flutter/explore-staging-tap.ts';
import {iosTouch, STAGING_EXTRA_DENY} from '../../packages/worker/src/ios/explore-ios.ts';
import {iosDenyPattern} from '../../scripts/ios-explore.ts';

/**
 * W11 follow-up to the first staging night: the iOS explorer sent its taps through the human input model on every lane
 * and typed its sample texts into any text field. On `staging-live` it now follows the Android staging rules: the exact
 * centre of the chosen control, no touch that a forbidden control would take, no icon-only control, no text into an
 * unlabeled, phone, composer or sign-in data field; and its deny pattern includes the staging target's own.
 */

const control = (over: Record<string, unknown> = {}): any =>
  ({id: 'a1', controlKey: 'k1', kind: 'tap', label: 'Some name', hint: '', identifier: '', enabled: true, box: {left: 20, top: 100, right: 280, bottom: 160}, center: [150, 130], ...over});
const field = (label: string, over: Record<string, unknown> = {}): any =>
  control({kind: 'textField', label, box: {left: 20, top: 200, right: 700, bottom: 280}, center: [258, 240], ...over});
const tap = (a: any, off = 0): any => ({kind: 'tap', actionId: a.id, label: a.label, center: [a.center[0] + off, a.center[1] + off]});
const type = (a: any): any => ({kind: 'type', actionId: a.id, label: a.label, center: [a.center[0] + 30, a.center[1] + 30], text: 'nepal'});
/** A deterministic random source that counts its calls. */
const counted = (seed = 7) => { let s = seed, calls = 0; const rand = () => { calls++; s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; return {rand, calls: () => calls}; };
const skipOf = (plan: unknown): string => (plan && typeof plan === 'object' && 'skip' in plan ? String((plan as {skip: string}).skip) : '');

test('staging touch plan: a tap goes to the exact centre; an icon-only control, a missing control and a forbidden control on the centre are skipped', () => {
  const name = control();
  assert.deepEqual(stagingTouchPlan(tap(name, 30), name, []), {point: [150, 130]}, 'the off-centre point of the step is not used');
  assert.deepEqual(stagingTouchPlan({kind: 'long-press', label: name.label}, name, []), {point: [150, 130]});
  assert.match(skipOf(stagingTouchPlan(tap(name), undefined, [])), /no located control/);
  assert.match(skipOf(stagingTouchPlan(tap(name), control({label: '', unlabeled: true}), [])), /icon-only/);
  // A smaller forbidden control (the follow button inside a row) sits on the chosen control's centre.
  assert.match(skipOf(stagingTouchPlan(tap(name), name, [{left: 120, top: 110, right: 180, bottom: 150}])), /tap point lies on a control/);
  // A forbidden container around the chosen control does not block it.
  assert.deepEqual(stagingTouchPlan(tap(name), name, [{left: 0, top: 0, right: 720, bottom: 1280}]), {point: [150, 130]});
  assert.match(skipOf(stagingTouchPlan({kind: 'double-tap'}, name, [])), /double tap/);
  for (const kind of ['scroll', 'swipe', 'back', 'relaunch', 'pull-to-refresh', 'hide-keyboard']) assert.equal(stagingTouchPlan({kind}, undefined, []), undefined, kind);
});

test('staging touch plan: text goes only into a labelled search-like field; composer, phone, sign-in data and unlabeled fields are skipped', () => {
  const search = field('Search users');
  assert.deepEqual(stagingTouchPlan(type(search), search, []), {point: [258, 240]}, 'the field is focused at its own point');
  for (const label of ['Add a comment', 'Type a message', 'Bio']) assert.match(skipOf(stagingTouchPlan(type(field(label)), field(label), [])), /composer/, label);
  assert.match(skipOf(stagingTouchPlan(type(field('Phone number')), field('Phone number'), [])), /phone-number/);
  for (const label of ['Email address', 'New password', 'Old Password']) assert.match(skipOf(stagingTouchPlan(type(field(label)), field(label), [])), /sign-in data field/, label);
  const blank = field('', {unlabeled: true});
  assert.match(skipOf(stagingTouchPlan({kind: 'type', label: 'textField@(258,240)'}, blank, [])), /unlabeled field/);
  assert.match(skipOf(stagingTouchPlan(type(search), undefined, [])), /no located control/);
});

test('iOS explorer touch: on staging-live the centre and no random draw; on other lanes the human-model point as before', () => {
  const name = control();
  const stagingRand = counted();
  assert.deepEqual(iosTouch('staging-live', tap(name, 30), name, [], stagingRand.rand), {point: [150, 130]});
  assert.deepEqual(iosTouch('staging-live', type(field('Search')), field('Search'), [], stagingRand.rand), {point: [258, 240]});
  assert.equal(stagingRand.calls(), 0, 'the staging lane never asks the human model');
  assert.match(skipOf(iosTouch('staging-live', tap(name), undefined, [], stagingRand.rand)), /no located control/);
  for (const lane of ['local', 'qa-clone'] as const) {
    const a = counted(11), b = counted(11);
    assert.deepEqual(iosTouch(lane, tap(name), name, [], a.rand), {point: humanTapPoint(name.box, name.center, b.rand)}, lane);
    assert.ok(a.calls() > 0, 'the human model is asked off the staging lane');
    // Off the staging lane nothing is skipped here: a step without a located control keeps its own point.
    assert.deepEqual(iosTouch(lane, tap(name, 5), undefined, [{left: 0, top: 0, right: 10, bottom: 10}], a.rand), {point: [155, 135]});
    assert.equal(iosTouch(lane, {kind: 'scroll', direction: 'DOWN'} as any, undefined, [], a.rand), undefined);
  }
});

test('iOS explorer deny pattern: on staging-live the staging target\'s own pattern is added; other lanes keep the mobile target\'s pattern', () => {
  const project = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
  const flutter = project.targets.filter((t: any) => t.kind === 'flutter' && t.explorer?.denyActionPattern);
  const base = flutter[0].explorer.denyActionPattern;
  const stg = project.targets.find((t: any) => t.id === 'nepolive-android-stg').explorer.denyActionPattern;
  assert.equal(iosDenyPattern(project, 'local'), base);
  assert.equal(iosDenyPattern(project, 'qa-clone'), base);
  const staging = iosDenyPattern(project, 'staging-live');
  assert.ok(staging.includes(stg), 'the staging target\'s pattern is part of it');
  assert.ok(staging.startsWith(base));
  // Compiled as the explorer does (with its own extra list): the W11 rules hold on iOS too.
  const deny = new RegExp(`${staging}|${STAGING_EXTRA_DENY}`, 'i');
  for (const text of ['Bookmark reel', '8', 'Message', 'Repost', 'Follow', 'Send gift']) assert.match(text, deny, text);
  // Navigation that stays open. ("Following" is not in this list: the explorer's own extra list names `follow` as a
  // plain substring, so the iOS staging lane has always denied it.)
  for (const text of ['Search', 'Profile', 'Home']) assert.doesNotMatch(text, deny, text);
  assert.throws(() => iosDenyPattern({targets: [{kind: 'web'}]}, 'staging-live'), /No Flutter explorer config/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {stagingForbiddenBoxes, stagingTapPointRefusal} from '../../packages/worker/src/engines/flutter/explore-staging-tap.ts';

const deny = /\bfollow\b|\blike\b|\bgift\b|send/i;
const node = (rect: number[], label: string, extra: object = {}) => ({rect, label, hint: '', identifier: '', enabled: true, button: true, tap: false, ...extra});

test('staging tap point: forbidden boxes are denied or text-less tappable controls; identifiers are read as words', () => {
  const nodes = [
    node([300, 100, 420, 160], 'Follow'),                                  // denied by label
    node([440, 100, 500, 160], '', {identifier: 'like_button'}),            // denied by identifier words
    node([440, 200, 500, 260], '+', {identifier: 'followButton'}),          // harmless label, denied by a camelCase identifier
    node([520, 100, 580, 160], ''),                                         // no real text
    node([20, 100, 280, 160], 'creator_name'),                              // allowed
    node([600, 100, 660, 160], 'Follow', {enabled: false}),                 // disabled: takes no touch
    node([0, 300, 700, 360], 'Followers', {button: false, tap: true}),      // allowed word
    node([0, 400, 700, 460], 'Send gift', {button: false, tap: false}),     // not tappable
  ];
  assert.deepEqual(stagingForbiddenBoxes(nodes, deny), [
    {left: 300, top: 100, right: 420, bottom: 160}, {left: 440, top: 100, right: 500, bottom: 160}, {left: 440, top: 200, right: 500, bottom: 260}, {left: 520, top: 100, right: 580, bottom: 160}]);
});

test('staging tap point: a tap is skipped when a smaller forbidden control holds the point; a forbidden container does not block its children', () => {
  const name = {left: 20, top: 100, right: 280, bottom: 160};
  const follow = {left: 300, top: 100, right: 420, bottom: 160};
  // The first night: the touch meant for the name landed on the Follow control beside it.
  assert.match(stagingTapPointRefusal([330, 130], name, [follow]) ?? '', /not tapped on the staging lane/);
  assert.equal(stagingTapPointRefusal([150, 130], name, [follow]), undefined, 'the centre of the name is free');
  // A person's row: one wide box with the follow button inside it. The row's centre is free, the button's area is not.
  const row = {left: 0, top: 500, right: 720, bottom: 620};
  const rowButton = {left: 560, top: 530, right: 700, bottom: 590};
  assert.equal(stagingTapPointRefusal([360, 560], row, [rowButton]), undefined);
  assert.match(stagingTapPointRefusal([600, 560], row, [rowButton]) ?? '', /not tapped/);
  // A denied or text-less container around the chosen control (a reel page) does not block the control inside it.
  const page = {left: 0, top: 0, right: 720, bottom: 1280};
  assert.equal(stagingTapPointRefusal([150, 130], name, [page]), undefined);
  // The chosen control's own box is never counted against it (its own rule decides).
  assert.equal(stagingTapPointRefusal([150, 130], name, [name]), undefined);
});

test('staging tap point: the driver aims at the exact centre on the staging lane and stops the app after a cancel with a fresh broker', () => {
  const driver = fs.readFileSync('packages/worker/src/engines/flutter/explore-driver-android.ts', 'utf8');
  assert.match(driver, /if \(stagingTap\) action = atCentre\(action, target\.center\);/);
  assert.match(driver, /stagingTapPointRefusal\(target\.center, target\.box, this\.stagingForbidden\)/);
  assert.match(driver, /if \(action\.kind === 'double-tap'\) return 'A double tap is skipped on the staging lane/);
  const setup = fs.readFileSync('packages/worker/src/engines/flutter/explore-android-setup.ts', 'utf8');
  assert.match(setup, /new DeviceBroker\(broker\.serial, broker\.pkg, undefined, undefined[^)]*\)\s*\.adb\(\['shell', 'am', 'force-stop', broker\.pkg\]\)/);
});

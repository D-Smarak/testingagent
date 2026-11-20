import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {checkAdbCommand} from '../../packages/worker/src/android/broker.ts';
import {bounds, flutterErrorCounts, flutterFrameStats, frameStats, latestAndroidFrame} from '../../packages/worker/src/android/diagnostics.ts';
import {compileFlow} from '../../packages/worker/src/android/flow.ts';
import {matrixOutcomes} from '../../packages/worker/src/engines/flutter/matrix.ts';

const dev = 'com.nepolive.nepo_live.dev';
const yaml = (commands: string) => `appId: ${dev}\n---\n${commands}\n`;

test('Android startup compiles nested flows, keyboard keys, and package-specific app links', () => {
  const startup = fs.readFileSync('targets/nepolive/flutter/flows/startup.yaml', 'utf8');
  assert.deepEqual(compileFlow(startup, dev), [{launchApp: {clearState: false}}, {tapOn: 'Skip intro'}, {assertVisible: 'Apply'}]);
  assert.deepEqual(compileFlow(yaml('- pressKey: BACK\n- hideKeyboard\n- openLink: nepolive:/invite'), dev, {
    links: {schemes: ['nepolive'], hosts: []},
  }), [{pressKey: 'BACK'}, {hideKeyboard: true}, {openLink: 'nepolive:/invite'}]);
  const keyboard = 'targets/nepolive/flutter/flows/keyboard.yaml';
  assert.deepEqual(compileFlow(fs.readFileSync(keyboard, 'utf8'), dev, {flowRoot: 'targets/nepolive/flutter/flows'}, keyboard), [
    {launchApp: {clearState: false}}, {tapOn: 'Skip intro'}, {assertVisible: 'Apply'}, {tapOn: {className: 'android.widget.EditText'}},
    {assertKeyboard: 'visible'}, {assertVisible: 'Apply'}, {hideKeyboard: true}, {assertKeyboard: 'hidden'},
    {tapOn: {className: 'android.widget.EditText'}}, {assertKeyboard: 'visible'}, {scroll: 'DOWN'}, {assertKeyboard: 'hidden'},
  ]);
});

test('Android flows refuse system actions, interpolation, dynamic commands and foreign packages', () => {
  for (const commands of [
    '- pressKey: HOME',
    '- runScript: foreign.js',
    '- runFlow: /tmp/foreign.yaml',
    '- launchApp: {appId: com.nepolive.nepo_live}',
    '- launchApp: {clearState: true}',
    '- openLink: https://example.test/',
    '- tapOn: "${USER_TOKEN}"',
    '- tapOn: &a hello\n- assertVisible: *a',
    '- tapOn: {text: one, text: two}',
  ]) assert.throws(() => compileFlow(yaml(commands), dev), commands);
  assert.throws(() => checkAdbCommand(['shell', 'input', 'keyevent', 'KEYCODE_HOME'], dev));
  assert.doesNotThrow(() => checkAdbCommand(['shell', '-tt', 'uiautomator', 'dump', '/dev/tty'], dev));
  assert.throws(() => checkAdbCommand(['shell', '-tt', 'uiautomator', 'dump', '/data/local/tmp/window.xml'], dev));
  assert.throws(() => checkAdbCommand(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'nepolive:/invite', '-p', 'com.nepolive.nepo_live'], dev));
});

test('Flutter summaries distinguish missing cases from passing cases and use time-scoped diagnostics', () => {
  const done = 'TA|signin-email|small-phone-360|1|closed';
  const missing = 'TA|signin-phone|small-phone-360|1|closed';
  const output = [{type: 'testStart', test: {id: 1, name: done}},
    {type: 'testDone', testID: 1, result: 'success', hidden: false, skipped: false}]
    .map(event => JSON.stringify(event)).join('\n');
  assert.deepEqual(matrixOutcomes(output, new Set([done, missing])),
    [{name: done, status: 'passed'}, {name: missing, status: 'blocked'}]);
  assert.deepEqual(bounds('[0,800][1080,1220]'), {left: 0, top: 800, right: 1080, bottom: 1220});
  assert.equal(flutterErrorCounts('10.123 RenderFlex overflowed\n21.000 RenderFlex overflowed', 20).overflow, 1);
  assert.deepEqual(frameStats('Flags,IntendedVsync,FrameCompleted\n0,100000000,120000000\n0,120000000,130000000', 0),
    {frames: 2, over16ms: 1, p95Ms: 20});
  assert.equal(latestAndroidFrame('Flags,FrameTimelineVsyncId,IntendedVsync,FrameCompleted\n0,15,120000000,130000000'), 120000000);
  assert.deepEqual(flutterFrameStats('130.222 flutter: TA_FRAME_TIMING_US 100000\n150.225 flutter: TA_FRAME_TIMING_US 8000,18000', 140),
    {frames: 2, over16ms: 1, p95Ms: 18});
});

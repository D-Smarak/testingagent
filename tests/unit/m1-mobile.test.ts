import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {ADB_TEXT} from '../../packages/contracts/src/index.ts';
import {checkAdbCommand, DeviceBroker} from '../../packages/worker/src/android/broker.ts';
import {parseDisplay, profileFromDisplay, resolveDeviceProfile} from '../../packages/worker/src/android/device-profile.ts';
import {compileFlow} from '../../packages/worker/src/android/flow.ts';
import {routesFromLog, stepChecks, stepPassAssertions} from '../../packages/worker/src/android/flow-outcomes.ts';
import {parseVmServiceAnnouncement} from '../../packages/worker/src/android/flutter-bridge.ts';
import {conclusivePassKeys} from '../../apps/coordinator/src/services/incidents.ts';

const dev = 'com.nepolive.nepo_live.dev';
const yaml = (commands: string) => `appId: ${dev}\n---\n${commands}\n`;

/** A broker whose adb answers come from a table, so gating logic runs without a device. */
class FakeBroker extends DeviceBroker {
  calls: string[][] = [];
  constructor(serial: string, private readonly answers: Record<string, {code: number; stdout: string; stderr?: string}>) { super(serial, dev); }
  override async adb(args: string[]) {
    checkAdbCommand(args, this.pkg);
    this.calls.push(args);
    const answer = this.answers[args.join(' ')] ?? {code: 1, stdout: ''};
    return {code: answer.code, stdout: answer.stdout, stderr: answer.stderr ?? ''} as any;
  }
}

test('the broker types only shell-inert ASCII, grants only listed runtime permissions, and forwards only explicit tcp ports', () => {
  for (const args of [
    ['shell', 'input', 'text', 'ta-user-a@testingagent.invalid'], ['shell', 'input', 'text', 'Strong.Pass_1%sword'],
    ['shell', 'pm', 'grant', dev, 'android.permission.CAMERA'], ['shell', 'pm', 'revoke', dev, 'android.permission.POST_NOTIFICATIONS'],
    ['forward', '--no-rebind', 'tcp:40111', 'tcp:37465'], ['forward', '--remove', 'tcp:40111'], ['forward', '--list'],
    ['shell', 'dumpsys', 'window', 'windows'], ['shell', 'dumpsys', 'window', 'displays'],
  ]) assert.doesNotThrow(() => checkAdbCommand(args, dev), args.join(' '));
  for (const args of [
    ['shell', 'input', 'text', 'a;reboot'], ['shell', 'input', 'text', '$(id)'], ['shell', 'input', 'text', "a'b"], ['shell', 'input', 'text', 'a&b'],
    ['shell', 'input', 'text', '९८४१'], ['shell', 'input', 'text', 'a b'], ['shell', 'input', 'text', '%d'], ['shell', 'input', 'text', 'x', 'y'],
    ['shell', 'pm', 'grant', 'com.nepolive.nepo_live', 'android.permission.CAMERA'], ['shell', 'pm', 'grant', 'com.android.chrome', 'android.permission.CAMERA'],
    ['shell', 'pm', 'grant', dev, 'android.permission.WRITE_SECURE_SETTINGS'], ['shell', 'pm', 'grant', dev, 'android.permission.SYSTEM_ALERT_WINDOW'],
    ['shell', 'pm', 'grant', dev, 'CAMERA'], ['shell', 'pm', 'reset-permissions'], ['shell', 'pm', 'revoke', dev, 'android.permission.CAMERA', '--user', '0'],
    ['forward', '--remove-all'], ['forward', 'tcp:1', 'localabstract:foo'], ['forward', '--no-rebind', 'tcp:40111', 'localabstract:chrome_devtools_remote'],
    ['shell', 'dumpsys', 'window', 'windows', '-a', 'x'],
  ]) assert.throws(() => checkAdbCommand(args, dev), /Device command refused/, args.join(' '));
  // Without a bound package nothing may be typed, granted or forwarded.
  assert.throws(() => checkAdbCommand(['shell', 'input', 'text', 'abc'], null));
  assert.throws(() => checkAdbCommand(['forward', '--no-rebind', 'tcp:40111', 'tcp:37465'], null));
  assert.ok(ADB_TEXT.test('User A 9800000000') && !ADB_TEXT.test('०९') && !ADB_TEXT.test('a!b'));
});

test('typing requires the granted app to own the focused window; Unicode never reaches adb', async () => {
  const resumed = `  topResumedActivity=ActivityRecord{1 u0 ${dev}/com.nepolive.nepo_live.MainActivity t5}`;
  const base = {'shell dumpsys activity activities': {code: 0, stdout: resumed}};
  const focused = (line: string) => ({...base, 'shell dumpsys window windows': {code: 0, stdout: `  mCurrentFocus=${line}\n  mFocusedApp=x`}});
  const ok = new FakeBroker('emulator-5554', {...focused(`Window{a1 u0 ${dev}/com.nepolive.nepo_live.MainActivity}`), 'shell input text Pass.1%ssword': {code: 0, stdout: ''}});
  await assert.doesNotReject(() => ok.assertFocusedWindow());
  await assert.doesNotReject(() => ok.inputText('Pass.1 sword'));
  for (const line of ['null', 'Window{b2 u0 NotificationShade}', 'Window{c3 u0 com.google.android.permissioncontroller/com.android.permissioncontroller.permission.ui.GrantPermissionsActivity}']) {
    await assert.rejects(() => new FakeBroker('emulator-5554', focused(line)).assertFocusedWindow(), (e: any) => e.policyBlocked === true, line);
  }
  // Android 15 reports focus under `displays`; a foreign focus there is refused even if `windows` would look clean.
  const android15 = (line: string) => ({...base, 'shell dumpsys window displays': {code: 0, stdout: `Display: mDisplayId=0\n  mCurrentFocus=${line}`},
    'shell dumpsys window windows': {code: 0, stdout: `  mCurrentFocus=Window{a1 u0 ${dev}/x.Main}`}});
  await assert.doesNotReject(() => new FakeBroker('emulator-5554', android15(`Window{a1 u0 ${dev}/x.Main}`)).assertFocusedWindow());
  await assert.rejects(() => new FakeBroker('emulator-5554', android15('Window{b2 u0 NotificationShade}')).assertFocusedWindow(), (e: any) => e.policyBlocked === true);
  const unicode = new FakeBroker('emulator-5554', focused(`Window{a1 u0 ${dev}/x.Main}`));
  await assert.rejects(() => unicode.inputText('९८४१२३४५६७'), /Unicode bridge/);
  await assert.rejects(() => unicode.inputText('p@ss!'), /Unicode bridge/);
  assert.equal(unicode.calls.length, 0);
});

test('permission changes report undeclared permissions instead of failing and refuse other packages', async () => {
  const broker = new FakeBroker('R58M123', {
    [`shell pm grant ${dev} android.permission.CAMERA`]: {code: 0, stdout: ''},
    [`shell pm revoke ${dev} android.permission.READ_CONTACTS`]: {code: 255, stdout: '', stderr: `java.lang.SecurityException: Package ${dev} has not requested permission android.permission.READ_CONTACTS`},
    [`shell pm grant ${dev} android.permission.RECORD_AUDIO`]: {code: 255, stdout: '', stderr: 'Exception occurred while executing grant'},
  });
  assert.equal(await broker.setPermission('android.permission.CAMERA', true), 'granted');
  assert.equal(await broker.setPermission('android.permission.READ_CONTACTS', false), 'not-requested');
  await assert.rejects(() => broker.setPermission('android.permission.RECORD_AUDIO', true), /Could not grant/);
  await assert.rejects(() => broker.setPermission('android.permission.WRITE_SECURE_SETTINGS', true), /Device command refused/);
});

test('flows compile Maestro inputText and launchApp permissions literally, refusing unknown names and interpolation', () => {
  assert.deepEqual(compileFlow(yaml('- launchApp:\n    permissions: {camera: allow, notifications: deny}\n- tapOn: Phone\n- inputText: "९८४१२३४५६७"\n- inputText: "ta@x.invalid"'), dev), [
    {launchApp: {clearState: false, permissions: {camera: 'allow', notifications: 'deny'}}}, {tapOn: 'Phone'}, {inputText: '९८४१२३४५६७'}, {inputText: 'ta@x.invalid'},
  ]);
  assert.deepEqual(compileFlow(yaml('- launchApp'), dev), [{launchApp: {clearState: false}}]);
  for (const commands of [
    '- launchApp: {permissions: {all: allow}}', '- launchApp: {permissions: {camera: unset}}', '- launchApp: {permissions: {}}',
    '- launchApp: {permissions: {android.permission.WRITE_SECURE_SETTINGS: allow}}', '- launchApp: {permissions: {__proto__: allow}}',
    '- inputText: "${PASSWORD}"', '- inputText: 9841', '- inputText: "line\\nbreak"', '- inputText: {text: a}',
  ]) assert.throws(() => compileFlow(yaml(commands), dev), commands);
});

test('the committed text-input flow compiles to a permission matrix, adb ASCII, bridge Unicode and an independent check', () => {
  const file = 'targets/nepolive/flutter/flows/text-input.yaml';
  assert.deepEqual(compileFlow(fs.readFileSync(file, 'utf8'), dev, {flowRoot: 'targets/nepolive/flutter/flows'}, file), [
    {launchApp: {clearState: false, permissions: {notifications: 'deny', camera: 'deny'}}}, {tapOn: 'Skip intro'}, {assertVisible: 'Apply'},
    {tapOn: {className: 'android.widget.EditText'}}, {assertKeyboard: 'visible'}, {inputText: 'TA-M1'}, {inputText: '९८४१'},
    {assertVisible: 'TA-M1९८४१'}, {hideKeyboard: true}, {assertKeyboard: 'hidden'},
  ]);
  assert.ok(ADB_TEXT.test('TA-M1') && !ADB_TEXT.test('९८४१'));
});

test('the device profile is a screen class from AVD or display metrics, never a unit identity', async () => {
  const display = parseDisplay('Display: mDisplayId=0\n  init=720x1280 320dpi base=720x1280 320dpi cur=720x1280 app=720x1216 rng=720x672-1216x1168');
  assert.deepEqual(display, {w: 720, h: 1280, dpi: 320});
  assert.equal(profileFromDisplay(display!).id, 'small-phone-360');
  assert.equal(profileFromDisplay({w: 1290, h: 2796, dpi: 480}).id, 'large-phone-430');
  // Landscape reports normalize to portrait; unknown sizes get a dp class.
  assert.equal(profileFromDisplay({w: 2400, h: 1080, dpi: 420}).id, 'android-411x914dp');
  assert.equal(parseDisplay('no display info'), undefined);
  const windows = {'shell dumpsys window displays': {code: 0, stdout: '  init=1080x2400 420dpi cur=1080x2400'}};
  const phoneA = await resolveDeviceProfile(new FakeBroker('R58M123ABC', windows));
  const phoneB = await resolveDeviceProfile(new FakeBroker('9A8B7C6D', windows));
  assert.deepEqual([phoneA.id, phoneA.source], ['android-411x914dp', 'display']);
  assert.equal(phoneA.id, phoneB.id);
  const avd = new FakeBroker('emulator-5554', {'emu avd name': {code: 0, stdout: 'ta-foldable\r\nOK\r\n'}});
  assert.deepEqual(await resolveDeviceProfile(avd), {id: 'duo-unfolded', source: 'avd'});
  // Different ta-* AVDs no longer share one profile id.
  const small = await resolveDeviceProfile(new FakeBroker('emulator-5556', {'emu avd name': {code: 0, stdout: 'ta-small-phone\nOK'}}));
  assert.equal(small.id, 'small-phone-360');
  assert.equal((await resolveDeviceProfile(new FakeBroker('emulator-5558', {}))).id, 'android-unknown-display');
});

test('a completed clean flow emits conclusive passes that can close step incidents; a stopped flow never does', () => {
  assert.deepEqual(stepChecks({tapOn: 'Apply'}), ['control-visibility', 'keyboard-occlusion']);
  assert.deepEqual(stepChecks({assertNotVisible: 'Error'}), ['control-visibility']);
  assert.deepEqual(stepChecks({inputText: 'x'}), []);
  const job = {id: 'j', project_id: 'p', environment_id: 'e'};
  const base = {location: 'startup', deviceProfile: 'small-phone-360'};
  const passes = stepPassAssertions({...base, completed: true, checked: ['control-visibility', 'keyboard-occlusion'], failed: []});
  assert.deepEqual(passes.map(a => [a.probe.defectClass, a.status]), [['control-visibility', 'passed'], ['keyboard-occlusion', 'passed']]);
  assert.equal(conclusivePassKeys(job, passes).size, 2);
  // An earlier step's pass must not close an incident that a later, unreached step opened.
  assert.deepEqual(stepPassAssertions({...base, completed: false, checked: ['control-visibility'], failed: []}), []);
  // A class that failed anywhere in the run is never reported as passed.
  const mixed = stepPassAssertions({...base, completed: true, checked: ['control-visibility', 'keyboard-occlusion'], failed: ['keyboard-occlusion']});
  assert.deepEqual(mixed.map(a => a.probe.defectClass), ['control-visibility']);
});

test('the VM service announcement and TA_ROUTE lines are parsed from the app log only in their exact forms', () => {
  const log = [
    '1763800000.1 I flutter : The Dart VM service is listening on http://127.0.0.1:41235/aB3_-x=/',
    '1763800001.2 I flutter : TA_ROUTE /splash', '1763800002.3 I flutter : TA_ROUTE /home', '1763800003.0 I flutter : TA_ROUTE /splash',
    '1763800004.4 I flutter : The Dart VM service is listening on http://127.0.0.1:43001/Zz9=/',
  ].join('\n');
  assert.deepEqual(parseVmServiceAnnouncement(log), {port: 43001, auth: 'Zz9='});
  assert.equal(parseVmServiceAnnouncement('The Dart VM service is listening on http://10.0.2.2:41235/abc=/'), undefined);
  assert.equal(parseVmServiceAnnouncement('nothing here'), undefined);
  assert.deepEqual(routesFromLog(log), ['/splash', '/home']);
});

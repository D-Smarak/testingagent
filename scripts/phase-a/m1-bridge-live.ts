// M1 live check of the in-app Flutter bridge on a granted device (AVD or physical phone, same code path).
// Compares the bridge's semantics snapshot with the platform UIAutomator tree (independent channel), reads the
// current route pattern, measures latency and confirms the adb forward is removed afterwards.
// Usage: tsx scripts/phase-a/m1-bridge-live.ts <serial> [package]
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {DeviceBroker} from '../../packages/worker/src/android/broker.ts';
import {bounds} from '../../packages/worker/src/android/diagnostics.ts';
import {FlutterBridge} from '../../packages/worker/src/android/flutter-bridge.ts';
import {resolveDeviceProfile} from '../../packages/worker/src/android/device-profile.ts';
import {root, state} from '../../packages/worker/src/config.ts';

const [serial, pkg = 'com.nepolive.nepo_live.dev'] = process.argv.slice(2);
if (!serial) throw Error('usage: m1-bridge-live.ts <serial> [package]');
const devices = JSON.parse(execFileSync(path.join(root, 'bin/testingagent'), ['device', 'list'], {encoding: 'utf8'}));
if (!devices.some((d: any) => d.id === serial && d.grants.includes(pkg))) throw Error(`${serial} has no TestingAgent grant for ${pkg}`);

const broker = new DeviceBroker(serial, pkg);
await broker.assertForeground();
const pid = (await broker.adb(['shell', 'pidof', pkg])).stdout.trim().split(/\s+/).at(-1)!;
const log = (await broker.adb(['logcat', '--pid=' + pid, '-d', '-s', 'flutter:V'])).stdout;
const bridge = new FlutterBridge(broker);
const t0 = Date.now();
await bridge.connect(log);
const connectMs = Date.now() - t0;
const route = await bridge.route();
const timings: number[] = [];
let snapshot = await bridge.semantics();
for (let i = 0; i < 5; i++) {
  const t = Date.now();
  snapshot = await bridge.semantics();
  timings.push(Date.now() - t);
}
await bridge.close();
const forwards = (await broker.adb(['forward', '--list'])).stdout.trim();

const xml = (await broker.adb(['shell', '-tt', 'uiautomator', 'dump', '/dev/tty'], {timeout: 14000})).stdout;
const platform = [...xml.matchAll(/<node\s+([^>]+)>/g)].map(([, source]) => Object.fromEntries([...source.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v])))
  .filter(a => a.package === pkg);
const labelled = snapshot.nodes.filter(n => n.label.trim());
const matched = labelled.map(n => {
  const twin = platform.find(a => (a.text || a['content-desc'] || '').trim() === n.label.trim());
  const box = twin && bounds(twin.bounds);
  if (!box) return {label: n.label.slice(0, 40), platform: false};
  const dx = Math.abs((box.left + box.right) / 2 - (n.rect[0] + n.rect[2]) / 2), dy = Math.abs((box.top + box.bottom) / 2 - (n.rect[1] + n.rect[3]) / 2);
  return {label: n.label.slice(0, 40), platform: true, centerDeltaPx: Math.round(Math.max(dx, dy))};
});
const report = {
  time: new Date().toISOString(), serial: serial.startsWith('emulator-') ? serial : 'physical', deviceProfile: await resolveDeviceProfile(broker), package: pkg,
  route, connectMs, semanticsMs: timings, devicePixelRatio: snapshot.devicePixelRatio, bridgeNodes: snapshot.nodes.length,
  bridgeTextFields: snapshot.nodes.filter(n => n.textField).length, platformEditTexts: platform.filter(a => a.class === 'android.widget.EditText').length,
  obscuredValuesReturned: snapshot.nodes.filter(n => n.obscured && n.value !== undefined).length,
  labelled: labelled.length, matchedOnPlatform: matched.filter(m => m.platform).length,
  maxCenterDeltaPx: Math.max(0, ...matched.flatMap(m => (m.platform ? [m.centerDeltaPx!] : []))), matched,
  forwardsAfterClose: forwards ? forwards.split('\n').length : 0,
};
const out = path.join(state, 'reports/phase-a/M1/bridge-live.json');
fs.mkdirSync(path.dirname(out), {recursive: true});
fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({...report, matched: undefined}, null, 2));

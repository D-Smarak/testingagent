// M9 Phase 9A on-device A/B: step observation RTT (M8 serial calls vs batched stepSnapshot) and ADB transport
// (subprocess `adb` CLI vs ADB server smart socket). Everything goes through DeviceBroker (allowlist, foreground and
// focused-window checks); the device must be a granted `ta-*` AVD or a granted physical phone.
//
//   npx tsx scripts/phase-a/m9-protocol-bench.ts --serial emulator-5554 --package com.nepolive.nepo_live.dev --rounds 50
//
// Arms are interleaved round-robin (A B C D, A B C D, …) so drift (GC, thermal, app state) hits every arm equally.
// Actions are `KEYCODE_TAB` (focus move inside the granted app; fail-closed foreground + focused-window checks run first).
import fs from 'node:fs';
import path from 'node:path';
import {adminApi} from '../../packages/cli/src/api.ts';
import {summarizeLatencies} from '../../packages/contracts/src/index.ts';
import {state} from '../../apps/coordinator/src/config.ts';
import {DeviceBroker, type AdbTransport} from '../../packages/worker/src/android/broker.ts';
import {FlutterBridge, imeFromSnapshot} from '../../packages/worker/src/android/flutter-bridge.ts';
let imeFallbacks = 0;
import {keyboardState} from '../../packages/worker/src/android/diagnostics.ts';
import {recordExperiment} from './m9-experiments.ts';

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const serial = arg('serial')!, pkg = arg('package', 'com.nepolive.nepo_live.dev')!;
const rounds = Number(arg('rounds', '50'));
const record = !process.argv.includes('--no-record');
const out = path.join(state, 'reports/phase-a/M9', arg('out', '9a-protocol-bench.json')!);
const version = arg('version', '');
const parentObserve = arg('parent-observe'), parentTransport = arg('parent-transport');
if (!serial) throw Error('--serial required');

// Fail closed: the coordinator must list this device with a grant for the package (same rule as job creation).
const device = (await adminApi('/devices')).find((d: any) => d.id === serial);
if (!device || !(device.grants ?? []).includes(pkg)) throw Error(`No coordinator grant for ${pkg} on ${serial}`);
if (device.kind === 'emulator' && !/^ta-/.test(device.avd_name ?? '')) throw Error('Emulators must be TestingAgent-owned ta-* AVDs');
// This script runs outside the job queue: never share a device with a coordinator job (checked now and every 10 rounds).
const {reportRows} = await import('./report-db.ts');
const deviceBusy = () => reportRows<{n: number}>(`SELECT count(*)::int AS n FROM jobs WHERE device_id=:'serial' AND status IN ('queued','running')`, {serial})[0].n > 0;
if (deviceBusy()) throw Error(`A coordinator job is queued/running on ${serial}; refusing to benchmark a shared device`);

const brokers: Record<AdbTransport, DeviceBroker> = {
  subprocess: new DeviceBroker(serial, pkg, undefined, undefined, {transport: 'subprocess'}),
  socket: new DeviceBroker(serial, pkg, undefined, undefined, {transport: 'socket'}),
};
const setup = brokers.subprocess;
const pid = (await setup.adb(['shell', 'pidof', pkg])).stdout.trim().split(/\s+/).at(-1);
if (!pid) {
  await setup.launch();
  await new Promise(r => setTimeout(r, 8000));
}
await setup.assertForeground();

async function connect(broker: DeviceBroker) {
  const current = (await broker.adb(['shell', 'pidof', pkg])).stdout.trim().split(/\s+/).at(-1)!;
  const log = await broker.adb(['logcat', '--pid=' + current, '-d', '-s', 'flutter:V'], {timeout: 8000});
  return new FlutterBridge(broker, undefined).connect(log.stdout, 15_000);
}
const bridges = {subprocess: await connect(brokers.subprocess), socket: await connect(brokers.socket)};
const hasStepSnapshot = bridges.subprocess.hasExtension('stepSnapshot');
if (!hasStepSnapshot) console.warn('WARNING: installed APK has no ext.testingagent.stepSnapshot; batched arms use the fallback path');

type Arm = {name: string; transport: AdbTransport; observe: 'legacy' | 'batched'};
const ARMS: Arm[] = [
  {name: 'legacy-subprocess', transport: 'subprocess', observe: 'legacy'},
  {name: 'batched-subprocess', transport: 'subprocess', observe: 'batched'},
  {name: 'legacy-socket', transport: 'socket', observe: 'legacy'},
  {name: 'batched-socket', transport: 'socket', observe: 'batched'},
];
const results: Record<string, {bridgeObserve: number[]; fullObserve: number[]; action: number[]; errors: string[]; rpc: number[]}> = {};
for (const a of ARMS) results[a.name] = {bridgeObserve: [], fullObserve: [], action: [], errors: [], rpc: []};

/** The M8 `mobile-explore` observe sequence vs the M9 one, timed as a whole and for the bridge part alone. */
async function observe(arm: Arm) {
  const broker = brokers[arm.transport], bridge = bridges[arm.transport];
  bridge.observeForegroundTtlMs = arm.observe === 'legacy' ? 0 : 750;
  const t0 = performance.now();
  await broker.assertForeground(); // waitForForeground
  if (arm.observe === 'legacy') await keyboardState(broker);
  await broker.adb(['shell', 'pidof', pkg]); // refreshPids
  const t1 = performance.now();
  const rpcBefore = bridge.rpcCalls;
  if (arm.observe === 'legacy') {
    await bridge.route(); // ensureBridge liveness probe
    await bridge.semantics();
    await bridge.uiHealth();
  } else {
    // M9 explore order: one stepSnapshot carries semantics + uiHealth + in-app IME; dumpsys input_method only if absent.
    const snap = await bridge.stepSnapshot({uiHealth: true});
    if (!imeFromSnapshot(snap)) {
      imeFallbacks++;
      await keyboardState(broker);
    }
  }
  const t2 = performance.now();
  return {full: t2 - t0, bridge: t2 - t1, rpc: bridge.rpcCalls - rpcBefore};
}

/** Bridge-only observation as the plan defines it (route + semantics + uiHealth incl. their foreground gates). */
async function bridgeOnly(arm: Arm) {
  const bridge = bridges[arm.transport];
  brokers[arm.transport].invalidateForeground();
  bridge.observeForegroundTtlMs = arm.observe === 'legacy' ? 0 : 750;
  const t0 = performance.now();
  if (arm.observe === 'legacy') {
    await bridge.route();
    await bridge.semantics();
    await bridge.uiHealth();
  } else await bridge.stepSnapshot({uiHealth: true});
  return performance.now() - t0;
}

const startedAt = new Date().toISOString();
for (let round = 0; round < rounds; round++) {
  for (const arm of ARMS) {
    const r = results[arm.name];
    try {
      const o = await observe(arm);
      r.fullObserve.push(o.full);
      r.rpc.push(o.rpc);
      r.bridgeObserve.push(await bridgeOnly(arm));
      const t = performance.now();
      await brokers[arm.transport].adb(['shell', 'input', 'keyevent', 'KEYCODE_TAB']);
      r.action.push(performance.now() - t);
    } catch (e: any) {
      r.errors.push(String(e?.message ?? e).slice(0, 160));
      if (e?.policyBlocked) {
        // Foreground lost (e.g. the TAB key moved into a WebView or the app crashed): relaunch our app only, then continue.
        await setup.launch().catch(() => undefined);
        await new Promise(res => setTimeout(res, 4000));
      }
    }
  }
  if ((round + 1) % 10 === 0) {
    process.stdout.write(`round ${round + 1}/${rounds}\n`);
    if (deviceBusy()) throw Error(`A coordinator job started on ${serial} during the benchmark; aborting (results discarded)`);
  }
}
for (const b of Object.values(bridges)) await b.close();

const summary = Object.fromEntries(ARMS.map(a => {
  const r = results[a.name], attempts = rounds;
  return [a.name, {
    bridgeObserveMs: summarizeLatencies(r.bridgeObserve),
    fullObserveMs: summarizeLatencies(r.fullObserve),
    actionMs: summarizeLatencies(r.action),
    rpcPerObserve: r.rpc.length ? r.rpc.reduce((x, y) => x + y, 0) / r.rpc.length : null,
    errors: r.errors.length, errorRate: Number((r.errors.length / attempts).toFixed(4)), errorSamples: r.errors.slice(0, 5),
  }];
}));
const report = {
  startedAt, finishedAt: new Date().toISOString(), serial, deviceKind: device.kind, avd: device.avd_name ?? null, package: pkg, rounds,
  apkHasStepSnapshot: hasStepSnapshot,
  imeFallbacks,
  socketStats: brokers.socket.stats, subprocessStats: brokers.subprocess.stats,
  arms: summary,
};
fs.writeFileSync(out, JSON.stringify(report, null, 2));
console.log(JSON.stringify(Object.fromEntries(Object.entries(summary).map(([k, v]: any) => [k, {bridgeP50: v.bridgeObserveMs.p50, fullP50: v.fullObserveMs.p50, actionP50: v.actionMs.p50, errors: v.errors}])), null, 2));
console.log('Wrote ' + out);

if (record) {
  const L = summary['legacy-subprocess'], B = summary['batched-subprocess'], S = summary['batched-socket'], LS = summary['legacy-socket'];
  const socketFallbackRate = brokers.socket.stats.socketCalls ? brokers.socket.stats.socketFallbacks / brokers.socket.stats.socketCalls : 0;
  const observeExp = await recordExperiment({
    key: 'm9.9a.observe.batched-stepsnapshot' + version, ...(parentObserve ? {parentExperimentId: parentObserve} : {}), component: 'protocol', projectName: 'nepolive',
    hypothesis: 'One ext.testingagent.stepSnapshot RPC (route+semantics+uiHealth+lifecycle) with a 750 ms read-only foreground TTL brings step observation from 3 RPC + 3 dumpsys to p50 < 300 ms on the AVD, with 0 errors.',
    baseline: {bridgeP50: L.bridgeObserveMs.p50, bridgeP95: L.bridgeObserveMs.p95, fullP50: L.fullObserveMs.p50, errorRate: L.errorRate, rpcPerObserve: L.rpcPerObserve},
    candidate: {bridgeP50: B.bridgeObserveMs.p50, bridgeP95: B.bridgeObserveMs.p95, fullP50: B.fullObserveMs.p50, errorRate: B.errorRate, rpcPerObserve: B.rpcPerObserve},
    bars: [{metric: 'bridgeP50', better: 'lower', max: 300}, {metric: 'errorRate', better: 'lower', max: 0}, {metric: 'fullP50', better: 'lower', mustNotRegress: true}],
    extraDelta: {apkHasStepSnapshot: hasStepSnapshot, serial, avd: device.avd_name},
  });
  // Orthogonal pivot after the measured bottleneck (dumpsys input_method 4.4 s): the full explore observation sequence.
  if (version) await recordExperiment({
    key: 'm9.9a.observe.in-app-ime' + version, component: 'protocol', projectName: 'nepolive', ...(parentTransport ? {parentExperimentId: parentTransport} : {}),
    hypothesis: 'Reporting keyboard state from the app (Flutter viewInsets inside stepSnapshot) removes the 4.4 s / 670 KB dumpsys input_method from every observation: full explore observe p50 drops >= 50% vs M8 with 0 errors and 0 dumpsys fallbacks.',
    baseline: {fullP50: L.fullObserveMs.p50, fullP95: L.fullObserveMs.p95, errorRate: L.errorRate},
    candidate: {fullP50: B.fullObserveMs.p50, fullP95: B.fullObserveMs.p95, errorRate: B.errorRate, imeFallbacks},
    bars: [{metric: 'fullP50', better: 'lower', minRelativeGain: 0.5}, {metric: 'errorRate', better: 'lower', max: 0}, {metric: 'imeFallbacks', better: 'lower', max: 0}],
  });
  // Pivot rule from docs/M9_PLAN.md: socket becomes default only with >= 25% p50 gain AND 0% error/disconnect rate.
  await recordExperiment({
    key: 'm9.9a.transport.adb-socket' + version, component: 'transport', projectName: 'nepolive', parentExperimentId: parentTransport ?? observeExp.row.id,
    hypothesis: 'A zero-dependency ADB smart-socket client behind DeviceBroker (no process-supervisor + adb CLI spawn per command) improves observe+action p50 by >= 25% with 0% errors/disconnects.',
    baseline: {fullObserveP50: B.fullObserveMs.p50, actionP50: L.actionMs.p50, legacyFullObserveP50: L.fullObserveMs.p50, errorRate: B.errorRate},
    candidate: {fullObserveP50: S.fullObserveMs.p50, actionP50: LS.actionMs.p50, legacyFullObserveP50: LS.fullObserveMs.p50, errorRate: Math.max(S.errorRate, LS.errorRate, socketFallbackRate)},
    bars: [{metric: 'fullObserveP50', better: 'lower', minRelativeGain: 0.25}, {metric: 'actionP50', better: 'lower', minRelativeGain: 0.25}, {metric: 'errorRate', better: 'lower', max: 0}],
    extraDelta: {socketStats: brokers.socket.stats},
  });
}

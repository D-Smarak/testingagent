import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyCrash,
  isAppCrashKind,
  parseLogcatLine,
  EXCERPT_MAX_BYTES,
  EXCERPT_MAX_LINES,
} from '../../packages/worker/src/engines/flutter/crash-classifier.ts';
import {checkAdbCommand} from '../../packages/worker/src/android/broker.ts';

const PKG = 'com.nepolive.nepo_live.dev';
const PID = '4321';

// Canned samples in the default `threadtime` format (what `adb logcat -d -t N` prints).
const JAVA_CRASH = `--------- beginning of crash
11-28 10:15:02.101  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main
11-28 10:15:02.101  4321  4321 E AndroidRuntime: Process: com.nepolive.nepo_live.dev, PID: 4321
11-28 10:15:02.101  4321  4321 E AndroidRuntime: java.lang.IllegalStateException: Fragment not attached to a context.
11-28 10:15:02.101  4321  4321 E AndroidRuntime: 	at androidx.fragment.app.Fragment.requireContext(Fragment.java:900)
11-28 10:15:02.101  4321  4321 E AndroidRuntime: 	at io.flutter.embedding.android.FlutterActivity.onResume(FlutterActivity.java:42)
11-28 10:15:02.140  4321  4321 I Process : Sending signal. PID: 4321 SIG: 9
`;

const NATIVE_CRASH = `--------- beginning of crash
11-28 10:20:11.500  4321  4377 F libc    : Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0 in tid 4377 (1.ui), pid 4321 (epo_live.dev)
11-28 10:20:11.700  4400  4400 F DEBUG   : *** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***
11-28 10:20:11.700  4400  4400 F DEBUG   : pid: 4321, tid: 4377, name: 1.ui  >>> com.nepolive.nepo_live.dev <<<
11-28 10:20:11.700  4400  4400 F DEBUG   : signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0000000000000000
`;

// Tombstone only (crash_dump pid, no libc line from the app pid): must still attribute via ">>> pkg <<<".
const NATIVE_ABORT_TOMBSTONE = `11-28 10:21:00.010  5000  5000 F DEBUG   : pid: 4321, tid: 4321, name: epo_live.dev  >>> com.nepolive.nepo_live.dev <<<
11-28 10:21:00.010  5000  5000 F DEBUG   : signal 6 (SIGABRT), code -1 (SI_QUEUE), fault addr --------
11-28 10:21:00.010  5000  5000 F DEBUG   : Abort message: 'Check failed: isolate != nullptr'
`;

const ANR = `11-28 10:30:40.000  1100  1180 E ActivityManager: ANR in com.nepolive.nepo_live.dev (com.nepolive.nepo_live.dev/com.nepolive.nepo_live.MainActivity)
11-28 10:30:40.000  1100  1180 E ActivityManager: PID: 4321
11-28 10:30:40.000  1100  1180 E ActivityManager: Reason: Input dispatching timed out (Waiting to send non-key event because the touched window has not finished processing certain input events)
11-28 10:30:40.000  1100  1180 E ActivityManager: Load: 3.2 / 2.9 / 2.1
`;

const ANR_IN_PROCESS = `11-28 10:30:35.000  4321  4330 I epo_live.dev: Thread[3,tid=4330,WaitingInMainSignalCatcherLoop,Thread*=0x7a,peer=0x13,"Signal Catcher"]: reacting to signal 3
11-28 10:30:35.300  4321  4330 I epo_live.dev: Wrote stack traces to tombstoned
`;

const OTHER_ANR = `11-28 10:31:00.000  1100  1180 E ActivityManager: ANR in com.google.android.gms.persistent
11-28 10:31:00.000  1100  1180 E ActivityManager: PID: 2222
11-28 10:31:00.000  1100  1180 E ActivityManager: Reason: executing service com.google.android.gms/.chimera.PersistentDirectBootAwareApiService
`;

// Prefix-collision guard: the production package must not be confused with the .dev flavor (and vice versa).
const PROD_ANR = `11-28 10:31:05.000  1100  1180 E ActivityManager: ANR in com.nepolive.nepo_live
11-28 10:31:05.000  1100  1180 E ActivityManager: PID: 3333
`;

const OTHER_SIGSEGV = `11-28 10:32:00.000  2900  2950 F libc    : Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x8 in tid 2950 (RenderThread), pid 2900 (droid.launcher3)
11-28 10:32:00.200  2990  2990 F DEBUG   : pid: 2900, tid: 2950, name: RenderThread  >>> com.android.launcher3 <<<
11-28 10:32:00.200  2990  2990 F DEBUG   : signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x8
`;

const OTHER_JAVA_CRASH = `11-28 10:33:00.000  2800  2800 E AndroidRuntime: FATAL EXCEPTION: main
11-28 10:33:00.000  2800  2800 E AndroidRuntime: Process: com.example.other, PID: 2800
11-28 10:33:00.000  2800  2800 E AndroidRuntime: java.lang.NullPointerException: boom
`;

const DART_UNHANDLED = `11-28 10:40:00.000  4321  4377 E flutter : [ERROR:flutter/runtime/dart_vm_initializer.cc(40)] Unhandled Exception: FormatException: Invalid radix-10 number (at character 1)
11-28 10:40:00.000  4321  4377 E flutter : #0      int._throwFormatException (dart:core-patch/integers_patch.dart:195:5)
`;

const CLEAN = `--------- beginning of main
11-28 10:50:00.000  4321  4321 I flutter : TA_ROUTE /home
11-28 10:50:01.000  4321  4340 D EGL_emulation: app_time_stats: avg=16.6ms min=15.9ms max=17.4ms count=60
11-28 10:50:02.000  4321  4321 I Choreographer: Skipped 3 frames!  The application may be doing too much work on its main thread.
`;

test('crash-classifier: Java uncaught exception is a java-crash charged to the app', () => {
  const v = classifyCrash({logcat: JAVA_CRASH, packageName: PKG, pid: PID, processDied: true});
  assert.equal(v.kind, 'java-crash');
  assert.match(v.reason, /java\.lang\.IllegalStateException/);
  assert.match(v.reason, /thread main/);
  assert.ok(!v.reason.includes('\n'));
  assert.ok(v.excerpt.some(l => l.includes('FATAL EXCEPTION')));
  assert.ok(v.excerpt.some(l => l.includes(`Process: ${PKG}`)));
  assert.ok(isAppCrashKind(v.kind));
});

test('crash-classifier: Java crash is attributed by the Process: line even without a known pid', () => {
  assert.equal(classifyCrash({logcat: JAVA_CRASH, packageName: PKG}).kind, 'java-crash');
});

test('crash-classifier: native SIGSEGV from the app pid is a native-crash', () => {
  const v = classifyCrash({logcat: NATIVE_CRASH, packageName: PKG, pid: PID, processDied: true});
  assert.equal(v.kind, 'native-crash');
  assert.match(v.reason, /SIGSEGV/);
  assert.ok(v.excerpt.some(l => l.includes('Fatal signal 11')));
  assert.ok(v.excerpt.some(l => l.includes(`>>> ${PKG} <<<`)));
  assert.ok(isAppCrashKind(v.kind));
});

test('crash-classifier: tombstone naming the package is a native-crash with the signal and abort message', () => {
  const v = classifyCrash({logcat: NATIVE_ABORT_TOMBSTONE, packageName: PKG, processDied: true});
  assert.equal(v.kind, 'native-crash');
  assert.match(v.reason, /SIGABRT/);
  assert.ok(v.excerpt.some(l => l.includes('Abort message')));
});

test('crash-classifier: ActivityManager "ANR in <pkg>" is an anr with its reason class', () => {
  const v = classifyCrash({logcat: ANR, packageName: PKG, pid: PID, processDied: true});
  assert.equal(v.kind, 'anr');
  assert.match(v.reason, /Input dispatching timed out/);
  assert.ok(!v.reason.includes('touched window'), 'reason keeps only the ANR class, not the free text');
  assert.ok(v.excerpt.some(l => l.includes('PID: 4321')));
  assert.equal(isAppCrashKind(v.kind), false);
});

test('crash-classifier: the app\'s own SIGQUIT stack dump (pid-scoped log) is an anr', () => {
  const v = classifyCrash({logcat: ANR_IN_PROCESS, packageName: PKG, pid: PID, processDied: true});
  assert.equal(v.kind, 'anr');
  assert.equal(v.excerpt.length, 2);
  // Without the pid the same lines cannot be attributed.
  assert.equal(classifyCrash({logcat: ANR_IN_PROCESS, packageName: PKG}).kind, 'none');
});

test('crash-classifier: another package\'s ANR, SIGSEGV or Java crash is ignored', () => {
  for (const logcat of [OTHER_ANR, PROD_ANR, OTHER_SIGSEGV, OTHER_JAVA_CRASH]) {
    assert.equal(classifyCrash({logcat, packageName: PKG, pid: PID}).kind, 'none');
    assert.equal(classifyCrash({logcat, packageName: PKG, pid: PID, processDied: true}).kind, 'process-death-unknown');
  }
  // And the .dev flavor's ANR is not charged to the production package name either.
  assert.equal(classifyCrash({logcat: ANR, packageName: 'com.nepolive.nepo_live', pid: '9'}).kind, 'none');
});

test('crash-classifier: other apps\' crashes around the app\'s own crash do not change the verdict', () => {
  const mixed = OTHER_SIGSEGV + OTHER_ANR + NATIVE_CRASH;
  assert.equal(classifyCrash({logcat: mixed, packageName: PKG, pid: PID, processDied: true}).kind, 'native-crash');
  const v = classifyCrash({logcat: OTHER_JAVA_CRASH + JAVA_CRASH, packageName: PKG, pid: PID});
  assert.equal(v.kind, 'java-crash');
  assert.ok(v.excerpt.every(l => !l.includes('com.example.other')));
});

test('crash-classifier: Dart "Unhandled Exception" from the app pid is flutter-unhandled', () => {
  const v = classifyCrash({logcat: DART_UNHANDLED, packageName: PKG, pid: PID, processDied: true});
  assert.equal(v.kind, 'flutter-unhandled');
  assert.match(v.reason, /FormatException/);
  assert.ok(isAppCrashKind(v.kind));
  // Same text from a different pid is not the app's.
  assert.equal(classifyCrash({logcat: DART_UNHANDLED, packageName: PKG, pid: '999'}).kind, 'none');
});

test('crash-classifier: a clean log is none, or process-death-unknown when the process died', () => {
  assert.deepEqual(classifyCrash({logcat: CLEAN, packageName: PKG, pid: PID}), {kind: 'none', reason: 'No crash evidence for the app in logcat', excerpt: []});
  const v = classifyCrash({logcat: CLEAN, packageName: PKG, pid: PID, processDied: true});
  assert.equal(v.kind, 'process-death-unknown');
  assert.equal(v.excerpt.length, 0);
  assert.equal(classifyCrash({logcat: '', packageName: PKG, pid: PID, processDied: true}).kind, 'process-death-unknown');
});

test('crash-classifier: excerpt is capped by line count and bytes', () => {
  const huge = 'x'.repeat(5000);
  const many = Array.from({length: 40}, (_, i) =>
    `11-28 10:00:00.${String(i).padStart(3, '0')}  ${PID}  4330 I epo_live.dev: reacting to signal 3 ${huge}`).join('\n');
  const v = classifyCrash({logcat: many, packageName: PKG, pid: PID});
  assert.equal(v.kind, 'anr');
  assert.ok(v.excerpt.length <= EXCERPT_MAX_LINES);
  assert.ok(Buffer.byteLength(v.excerpt.join('\n'), 'utf8') <= EXCERPT_MAX_BYTES);
  assert.ok(v.excerpt.every(l => l.length <= 300));
});

test('crash-classifier: parses epoch, time and brief formats', () => {
  assert.deepEqual(
    (({pid, tag}) => ({pid, tag}))(parseLogcatLine('1764324902.101  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main')),
    {pid: '4321', tag: 'AndroidRuntime'});
  assert.deepEqual(
    (({pid, tag, msg}) => ({pid, tag, msg}))(parseLogcatLine('11-28 10:15:02.101 E/flutter ( 4321): Unhandled Exception: Bad state')),
    {pid: '4321', tag: 'flutter', msg: 'Unhandled Exception: Bad state'});
  assert.equal(parseLogcatLine('E/AndroidRuntime( 4321): FATAL EXCEPTION: main').pid, '4321');
  const brief = `F/libc    ( 4321): Fatal signal 6 (SIGABRT), code -1 (SI_QUEUE) in tid 4321 (epo_live.dev), pid 4321 (epo_live.dev)`;
  assert.equal(classifyCrash({logcat: brief, packageName: PKG, pid: PID}).kind, 'native-crash');
});

test('crash-classifier: the widened explore crash-log query stays inside the DeviceBroker logcat allowlist', () => {
  assert.doesNotThrow(() => checkAdbCommand(['logcat', '--pid=' + PID, '-d', '-t', '2000'], PKG));
  // The broker still refuses unscoped reads and buffer clearing.
  assert.throws(() => checkAdbCommand(['logcat', '-d', '-t', '2000'], PKG));
  assert.throws(() => checkAdbCommand(['logcat', '-c'], PKG));
  assert.throws(() => checkAdbCommand(['logcat', '--pid=' + PID, '-d', '-b', 'main,system,crash'], PKG));
});

// ---- Real-device shapes (P8 p8.crash-real, 2026-12-03). The packet reads `logcat --pid=<pid> -d -v epoch -s flutter:V
// AndroidRuntime:E`. liblog prints epoch seconds right-aligned in 19 characters (`%19lld`), so every line starts with
// spaces; the classifier anchored on the first digit, parsed no pid from any epoch line and so said "none".
const FIX_PID = '12873';
const FIX_PKG = 'internal.testingagent.pilot';

// Profile (AOT) build, TBM-X01: `Future.delayed(Duration.zero, () => throw StateError(...))` with no zone or
// PlatformDispatcher handler. The engine logs it from the 1.ui thread; AOT traces carry a "*** ***" header block.
const PROFILE_EPOCH_UNHANDLED = `--------- beginning of main
         1764760418.204 12873 12873 I flutter : TA_ROUTE /me/settings/about
         1764760421.377 12873 12904 E flutter : [ERROR:flutter/runtime/dart_vm_initializer.cc(40)] Unhandled Exception: Bad state: TA diagnostic uncaught error
         1764760421.377 12873 12904 E flutter : *** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***
         1764760421.377 12873 12904 E flutter : pid: 12873, tid: 12904, name 1.ui
         1764760421.377 12873 12904 E flutter : os: android arch: arm64 comp: yes sim: no
         1764760421.377 12873 12904 E flutter : isolate_dso_base: 7b2c400000, vm_dso_base: 7b2c400000
         1764760421.377 12873 12904 E flutter :     #00 abs 0000007b2c6a1f3c virt 00000000002a1f3c _kDartIsolateSnapshotInstructions+0x1d1f3c
`;

// Profile build with a symbolic stack under the same engine line.
const PROFILE_EPOCH_SYMBOLIC = `         1764760421.377 12873 12904 E flutter : [ERROR:flutter/runtime/dart_vm_initializer.cc(40)] Unhandled Exception: Bad state: TA diagnostic uncaught error
         1764760421.377 12873 12904 E flutter : #0      AboutScreen.build.<anonymous closure>.<anonymous closure> (package:ta_bench_mobile/screens/settings.dart)
         1764760421.377 12873 12904 E flutter : #1      _rootRun (dart:async/zone.dart)
`;

// Debug (JIT) build, default threadtime format.
const DEBUG_THREADTIME_UNHANDLED = `12-03 11:13:41.377 12873 12904 E flutter : [ERROR:flutter/runtime/dart_vm_initializer.cc(40)] Unhandled Exception: Bad state: TA diagnostic uncaught error
12-03 11:13:41.377 12873 12904 E flutter : #0      AboutScreen.build.<anonymous closure>.<anonymous closure> (package:ta_bench_mobile/screens/settings.dart:207:83)
12-03 11:13:41.377 12873 12904 E flutter : #1      new Future.delayed.<anonymous closure> (dart:async/future.dart:419:42)
`;

// A clean profile run of the same packet: route prints only.
const PROFILE_EPOCH_CLEAN = `--------- beginning of main
         1764760300.010 12873 12873 I flutter : TA_ROUTE /home
         1764760301.512 12873 12873 I flutter : TA_ROUTE /me/settings
         1764760302.001 12873 12873 I flutter : TA_ROUTE /me/settings/about
`;

test('crash-classifier: epoch lines keep their pid despite the 19-character right-aligned seconds', () => {
  const l = parseLogcatLine('         1764760421.377 12873 12904 E flutter : [ERROR:x] Unhandled Exception: Bad state: y');
  assert.deepEqual({pid: l.pid, tag: l.tag}, {pid: FIX_PID, tag: 'flutter'});
  assert.equal(parseLogcatLine('  12-03 11:13:41.377 12873 12904 E flutter : x').pid, FIX_PID);
  assert.equal(parseLogcatLine('   E/flutter (12873): x').pid, FIX_PID);
});

test('crash-classifier: profile build, epoch format, uncaught Dart error → flutter-unhandled for the app pid', () => {
  for (const logcat of [PROFILE_EPOCH_UNHANDLED, PROFILE_EPOCH_SYMBOLIC]) {
    const v = classifyCrash({logcat, packageName: FIX_PKG, pid: FIX_PID});
    assert.equal(v.kind, 'flutter-unhandled');
    assert.equal(v.reason, 'Dart unhandled exception (Bad state)');
    assert.equal(v.excerpt.length, 1);
    assert.ok(v.excerpt[0].includes('dart_vm_initializer.cc'));
    assert.ok(isAppCrashKind(v.kind));
  }
  // Fail-closed attribution: another pid, or no pid at all, is not the app's.
  assert.equal(classifyCrash({logcat: PROFILE_EPOCH_UNHANDLED, packageName: FIX_PKG, pid: '999'}).kind, 'none');
  assert.equal(classifyCrash({logcat: PROFILE_EPOCH_UNHANDLED, packageName: FIX_PKG}).kind, 'none');
  // The AOT trace header ("pid: N, tid: M, name 1.ui") is not read as a native tombstone, even when the process died.
  assert.equal(classifyCrash({logcat: PROFILE_EPOCH_UNHANDLED, packageName: FIX_PKG, pid: '999', processDied: true}).kind, 'process-death-unknown');
});

test('crash-classifier: debug build, threadtime format, uncaught Dart error → flutter-unhandled', () => {
  const v = classifyCrash({logcat: DEBUG_THREADTIME_UNHANDLED, packageName: FIX_PKG, pid: FIX_PID});
  assert.equal(v.kind, 'flutter-unhandled');
  assert.equal(v.reason, 'Dart unhandled exception (Bad state)');
  assert.equal(classifyCrash({logcat: DEBUG_THREADTIME_UNHANDLED, packageName: FIX_PKG, pid: '999'}).kind, 'none');
});

test('crash-classifier: a clean profile run in epoch format stays none (p8.crash-clean)', () => {
  assert.equal(classifyCrash({logcat: PROFILE_EPOCH_CLEAN, packageName: FIX_PKG, pid: FIX_PID}).kind, 'none');
  // Another process's uncaught error in the same dump does not make the clean run crash.
  const other = PROFILE_EPOCH_SYMBOLIC.replaceAll(' 12873 12904 ', ' 20001 20002 ');
  assert.equal(classifyCrash({logcat: PROFILE_EPOCH_CLEAN + other, packageName: FIX_PKG, pid: FIX_PID}).kind, 'none');
});

test('crash-classifier: epoch-format Java crash and native signal from the app pid are still classified', () => {
  const java = JAVA_CRASH.split('\n').map(l => l.replace(/^11-28 10:15:02\.101/, '         1764324902.101')).join('\n');
  assert.equal(classifyCrash({logcat: java, packageName: PKG, pid: PID}).kind, 'java-crash');
  const native = '         1764325211.500  4321  4377 F libc    : Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0 in tid 4377 (1.ui), pid 4321 (epo_live.dev)';
  assert.equal(classifyCrash({logcat: native, packageName: PKG, pid: PID}).kind, 'native-crash');
});

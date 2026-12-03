// W10 X8.1 — the shared fixture step: bootstrap, analyze, test, build the clean and planted profile APKs and the
// iOS simulator build, start `ta-bench-social` on loopback, `adb reverse` per device.
//
// The build runs in a copy under `.state/x10/work/<sha>/` so the checkout stays clean (`bootstrap.sh` generates
// platform folders and `--with-bridge` swaps `lib/ta_hook.dart`). The copy keeps the repository layout that
// `bootstrap.sh` expects for the bridge source (`../../targets/nepolive/flutter/testingagent_bridge.dart`).
import fs from 'node:fs';
import path from 'node:path';
import type {PacketRun} from './evidence.ts';
import {sha256File} from './evidence.ts';
import {repoRoot, which} from './host.ts';
import {FIXTURE_PORT, diagnosticPlants} from './policy.ts';

export type FixtureBuild = {
  workDir: string;
  appDir: string;
  apks: {clean?: string; plants?: string; diagnostic?: string};
  sha256: {clean?: string; plants?: string; diagnostic?: string; iosSimulator?: string};
  iosApp?: string;
  /** iOS simulator build without plants (P2/P6 iOS rows on the clean backend), copied out of the build folder. */
  iosAppClean?: string;
};

export type FixtureBuildOptions = {ios: boolean; plants: boolean; diagnostic?: boolean; iosClean?: boolean; reuse?: boolean};

const FIXTURE_FILES = ['lib', 'test', 'tool', 'pubspec.yaml', 'analysis_options.yaml', 'bootstrap.sh'];

export function fixtureWorkDir(sha: string) {
  return path.join(repoRoot, '.state/x10/work', (sha || 'unknown').slice(0, 12));
}

/** Copy the committed fixture sources into the work dir (fresh each time: no stale generated files). */
export function stageFixture(sha: string): {workDir: string; appDir: string} {
  const workDir = fixtureWorkDir(sha);
  const appDir = path.join(workDir, 'fixtures/ta-bench-mobile');
  fs.rmSync(path.join(workDir, 'fixtures'), {recursive: true, force: true});
  fs.mkdirSync(appDir, {recursive: true});
  for (const f of FIXTURE_FILES) fs.cpSync(path.join(repoRoot, 'fixtures/ta-bench-mobile', f), path.join(appDir, f), {recursive: true});
  const bridgeDir = path.join(workDir, 'targets/nepolive/flutter');
  fs.mkdirSync(bridgeDir, {recursive: true});
  fs.copyFileSync(path.join(repoRoot, 'targets/nepolive/flutter/testingagent_bridge.dart'), path.join(bridgeDir, 'testingagent_bridge.dart'));
  return {workDir, appDir};
}

const dartDefines = (plants?: string) => [`--dart-define=TA_BENCH_API=http://127.0.0.1:${FIXTURE_PORT}`, ...(plants ? [`--dart-define=TA_PLANTS=${plants}`] : [])];

/**
 * Build everything the device packets need. Any compiler failure ends the step with BLOCKED and the compiler output
 * saved under `logs/` (the fixture was written without a Flutter SDK; small fixes are expected and easy to report).
 */
export async function buildFixture(run: PacketRun, sha: string, opts: FixtureBuildOptions): Promise<FixtureBuild | undefined> {
  if (opts.reuse) {
    const cached = cachedBuild(sha, opts);
    if (cached) {
      run.add({id: 'fixture.cached', title: 'fixture build for this commit reused', status: 'PASS', reason: 'cached', detail: `clean ${cached.sha256.clean?.slice(0, 12)}${cached.sha256.plants ? ', plants ' + cached.sha256.plants.slice(0, 12) : ''} (pass --rebuild for a fresh build)`});
      return cached;
    }
  }
  const flutter = which('flutter', 'TA_X10_FLUTTER');
  if (!flutter) {
    run.add({id: 'fixture.flutter', title: 'Flutter SDK on PATH', status: 'BLOCKED', reason: 'flutter-missing', missing: 'install Flutter 3.24+ or set TA_X10_FLUTTER'});
    return undefined;
  }
  const {workDir, appDir} = stageFixture(sha);
  const env = {...process.env, CI: 'true', FLUTTER_SUPPRESS_ANALYTICS: 'true'};
  const step = async (id: string, title: string, args: string[], cmd = flutter, timeoutMs = 20 * 60_000) => {
    const r = await run.sh(cmd, args, {cwd: appDir, env, timeoutMs, log: `fixture-${id}`});
    const ok = r.code === 0;
    run.add({id: `fixture.${id}`, title, status: ok ? 'PASS' : 'BLOCKED', reason: ok ? 'ok' : 'fixture-compile',
      ...(ok ? {} : {detail: tail(r.stdout + '\n' + r.stderr), missing: `fix the fixture (see logs/fixture-${id}.log) and re-run`})});
    return ok;
  };
  if (!(await step('bootstrap', 'bootstrap.sh --with-bridge (platform folders, ids, reviewed bridge)', ['bootstrap.sh', '--with-bridge'], 'bash'))) return undefined;
  if (!(await step('analyze', 'flutter analyze', ['analyze', '--no-fatal-infos']))) return undefined;
  if (!(await step('test', 'flutter test (router, i18n, plant switches)', ['test']))) return undefined;
  const out: FixtureBuild = {workDir, appDir, apks: {}, sha256: {}};
  const apkPath = path.join(appDir, 'build/app/outputs/flutter-apk/app-profile.apk');
  const keep = (name: string) => {
    const dest = path.join(workDir, `pilot-${name}.apk`);
    fs.copyFileSync(apkPath, dest);
    return dest;
  };
  if (!(await step('apk-clean', 'profile APK, clean reference build', ['build', 'apk', '--profile', ...dartDefines()]))) return undefined;
  out.apks.clean = keep('clean');
  out.sha256.clean = sha256File(out.apks.clean);
  if (opts.plants) {
    if (!(await step('apk-plants', 'profile APK, TA_PLANTS=all', ['build', 'apk', '--profile', ...dartDefines('all')]))) return undefined;
    out.apks.plants = keep('plants');
    out.sha256.plants = sha256File(out.apks.plants);
  }
  if (opts.diagnostic) {
    // Diagnostics-only plants (never in `all`, never scored): the crash and hang triggers for P8.
    const ids = diagnosticPlants(repoRoot).map(p => p.id);
    if (!(await step('apk-diagnostic', 'profile APK, diagnostics-only plants', ['build', 'apk', '--profile', ...dartDefines(ids.join(','))]))) return undefined;
    out.apks.diagnostic = keep('diagnostic');
    out.sha256.diagnostic = sha256File(out.apks.diagnostic);
  }
  // The clean iOS build first: the planted one below stays in the build folder (`iosApp`), the clean one is copied out.
  if (opts.iosClean) {
    if (process.platform !== 'darwin') {
      run.add({id: 'fixture.ios-sim-clean', title: 'iOS simulator build, clean', status: 'SKIP', reason: 'not-macos'});
    } else if (await step('ios-sim-clean', 'iOS simulator build (debug, clean reference)', ['build', 'ios', '--simulator', '--debug', ...dartDefines()])) {
      const app = path.join(appDir, 'build/ios/iphonesimulator/Runner.app');
      if (fs.existsSync(app)) {
        const dest = path.join(workDir, 'pilot-clean-sim.app');
        fs.rmSync(dest, {recursive: true, force: true});
        fs.cpSync(app, dest, {recursive: true});
        out.iosAppClean = dest;
      }
    }
  }
  if (opts.ios) {
    if (process.platform !== 'darwin') {
      run.add({id: 'fixture.ios-sim', title: 'iOS simulator build', status: 'SKIP', reason: 'not-macos'});
    } else if (await step('ios-sim', 'iOS simulator build (debug, TA_PLANTS=all)', ['build', 'ios', '--simulator', '--debug', ...dartDefines('all')])) {
      const app = path.join(appDir, 'build/ios/iphonesimulator/Runner.app');
      if (fs.existsSync(app)) out.iosApp = app;
    }
  }
  run.write('fixture-build.json', {sha, sha256: out.sha256, ios: !!out.iosApp, iosClean: !!out.iosAppClean});
  fs.writeFileSync(path.join(workDir, 'fixture-build.json'), JSON.stringify({sha, ...out}, null, 2));
  return out;
}

/** A build of the same commit made by an earlier packet run (APK hashes re-verified). */
export function cachedBuild(sha: string, opts: Omit<FixtureBuildOptions, 'reuse'>): FixtureBuild | undefined {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(fixtureWorkDir(sha), 'fixture-build.json'), 'utf8')) as FixtureBuild & {sha: string};
    if (rec.sha !== sha || !rec.apks.clean || sha256File(rec.apks.clean) !== rec.sha256.clean) return undefined;
    if (opts.plants && (!rec.apks.plants || sha256File(rec.apks.plants) !== rec.sha256.plants)) return undefined;
    if (opts.diagnostic && (!rec.apks.diagnostic || sha256File(rec.apks.diagnostic) !== rec.sha256.diagnostic)) return undefined;
    if (opts.ios && process.platform === 'darwin' && !(rec.iosApp && fs.existsSync(rec.iosApp))) return undefined;
    if (opts.iosClean && process.platform === 'darwin' && !(rec.iosAppClean && fs.existsSync(rec.iosAppClean))) return undefined;
    return rec;
  } catch {
    return undefined;
  }
}

const tail = (s: string, lines = 25) => s.split('\n').filter(l => l.trim()).slice(-lines).join(' ⏎ ').slice(0, 1500);

export type Backend = {port: number; reset(body?: object): Promise<void>; control(pathName: string, body?: object): Promise<any>; close(): Promise<void>};

/** Start `ta-bench-social` in this process on loopback. `plants`: switch string ("all", "clean", ids). */
export async function startBackend(plants = 'clean', port = FIXTURE_PORT, opts: {frozenClock?: boolean} = {}): Promise<Backend> {
  const mod: any = await import(new URL('../../fixtures/ta-bench-social/server.mjs', import.meta.url).href);
  const fx = await mod.start({port, host: '127.0.0.1', plants, frozenClock: !!opts.frozenClock});
  const control = async (pathName: string, body?: object) => {
    const r = await fetch(`http://127.0.0.1:${fx.port}${pathName}`, {method: body === undefined ? 'GET' : 'POST', headers: {'Content-Type': 'application/json'}, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000)});
    return r.json();
  };
  return {
    port: fx.port,
    control,
    reset: async (body = {}) => { await control('/__reset', body); },
    close: () => fx.close(),
  };
}

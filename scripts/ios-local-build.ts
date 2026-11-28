#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {Command, Option} from 'commander';
import {assertIOSBundleId, localIOSBundleIds} from '../packages/worker/src/ios/policy.ts';
import {findTool} from '../packages/worker/src/platform/tools.ts';
import {hashFile, root, run, state, under, underWorkspace} from '../packages/worker/src/runtime.ts';
import {type IosBuildTarget, verifyIosBuildDir, verifyPackagedIosApp} from './ios-build-verify.ts';

const program = new Command()
  .description('Build an owner-approved dev/stg Flutter iOS app from a clean local source snapshot')
  .requiredOption('--source <repo>')
  .requiredOption('--bundle-id <id>')
  // prod_phase1 builds only with the production bundle ID, under the owner override recorded in the mac-lab CHANGELOG (2026-11-28).
  .addOption(new Option('--flavor <flavor>').choices(['dev', 'stg', 'prod_phase1']).makeOptionMandatory())
  .option('--flutter <path>')
  .option('--entrypoint <file>', 'Committed Dart entrypoint', 'lib/main.dart')
  .option('--physical-unsigned', 'Produce an unsigned device app')
  .option('--physical-signed', 'Produce a device app signed by the Xcode project team (automatic signing)')
  .addOption(new Option('--firebase-config <source>', 'synthetic: inert plist (default); committed: the source repo\'s own committed GoogleService-Info.plist, for apps that must start with real Firebase (owner override)')
    .choices(['synthetic', 'committed']).default('synthetic'))
  .addOption(new Option('--build-mode <mode>', 'Flutter build mode; iOS opens profile/release builds from the home screen, debug builds only under Flutter tooling')
    .choices(['debug', 'profile', 'release']).default('debug'))
  .option('--overlay <name>', 'Reviewed overlay from targets/nepolive/flutter/ios-overlays.json (SHA-256 pinned), e.g. companion-staging')
  .option('--dart-define <kv...>', 'KEY=VALUE pairs; only keys the overlay lists are accepted');
program.parse();
const options = program.opts();
if (options.physicalUnsigned && options.physicalSigned) program.error('Choose one of --physical-unsigned or --physical-signed');
if (options.buildMode !== 'debug' && !options.physicalSigned && !options.physicalUnsigned) program.error('Simulator builds support only --build-mode debug');
const target: IosBuildTarget = options.physicalSigned ? 'physical-signed' : options.physicalUnsigned ? 'physical-unsigned' : 'simulator';
type IosOverlay = {entrypoint?: string; patch: string; sha256: string; files: {from: string; to: string; sha256: string}[]; dartDefines?: string[]};
const overlays: Record<string, IosOverlay> = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/flutter/ios-overlays.json'), 'utf8'));
const overlay: IosOverlay | undefined = options.overlay ? overlays[options.overlay] : undefined;
if (options.overlay && (!overlay || options.overlay.startsWith('$'))) program.error('Unknown overlay: ' + options.overlay);
const dartDefines: string[] = [];
for (const kv of (options.dartDefine ?? []) as string[]) {
  const m = /^([A-Z][A-Z0-9_]{1,40})=([A-Za-z0-9:/._@-]{0,200})$/.exec(kv);
  if (!m || !overlay?.dartDefines?.includes(m[1])) program.error('Dart define not allowed by the overlay: ' + kv.split('=')[0]);
  dartDefines.push('--dart-define=' + kv);
}
const deviceFlag: Record<IosBuildTarget, string[]> = {
  'simulator': ['--simulator'],
  'physical-unsigned': ['--no-codesign'],
  'physical-signed': [],
};

/** Apply a reviewed overlay: every input must match its pinned SHA-256 before and after copying. */
async function applyOverlay(spec: IosOverlay, checkout: string) {
  const targets = path.join(root, 'targets');
  const patch = under(targets, path.resolve(root, spec.patch));
  if ((await hashFile(patch)).sha256 !== spec.sha256) throw Error('iOS overlay patch SHA-256 does not match ios-overlays.json');
  const applied = await run('git', ['apply', '--unidiff-zero', '--whitespace=nowarn', patch], {cwd: checkout, env: {GIT_CEILING_DIRECTORIES: path.dirname(checkout)}});
  if (applied.code !== 0) throw Error('Reviewed iOS overlay does not match the committed source');
  for (const file of spec.files) {
    const from = under(targets, path.resolve(root, file.from));
    if ((await hashFile(from)).sha256 !== file.sha256) throw Error('Overlay file SHA-256 does not match ios-overlays.json: ' + file.from);
    const to = path.join(checkout, file.to);
    fs.mkdirSync(path.dirname(to), {recursive: true});
    under(checkout, path.dirname(to));
    fs.copyFileSync(from, to);
  }
}

/**
 * Staging never copies GoogleService-Info.plist (it may hold project credentials), but Xcode projects
 * often copy one per flavor in a build phase. Like the Android builder's synthetic google-services.json,
 * write an inert plist for the approved bundle ID at the usual paths. No real Firebase project is reachable.
 */
/** Copy the repo's committed Firebase client plists (same revision as the staged inputs) without printing them. */
function copyCommittedFirebasePlists(source: string, revision: string, checkout: string, flavor: string) {
  const firebaseEnv = flavor.startsWith('prod') ? 'prod' : flavor;
  for (const relative of ['ios/Runner/GoogleService-Info.plist', `ios/Runner/Firebase/${firebaseEnv}/GoogleService-Info.plist`]) {
    // Not run(): its output redaction would rewrite the API key. Raw bytes, never printed.
    let blob: Buffer;
    try {
      blob = execFileSync('git', ['-C', source, 'show', `${revision}:${relative}`], {timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1024 ** 2});
    } catch {
      throw Error('Committed Firebase config missing: ' + relative);
    }
    const destination = path.join(checkout, relative);
    fs.mkdirSync(path.dirname(destination), {recursive: true});
    under(checkout, path.dirname(destination));
    fs.writeFileSync(destination, blob, {mode: 0o600});
  }
}

function writeSyntheticFirebasePlists(checkout: string, bundleId: string, flavor: string) {
  const values: Record<string, string> = {
    API_KEY: 'SYNTHETIC_TESTINGAGENT_KEY',
    GCM_SENDER_ID: '000000000000',
    PLIST_VERSION: '1',
    BUNDLE_ID: bundleId,
    PROJECT_ID: 'testingagent-local',
    STORAGE_BUCKET: 'testingagent-local.invalid',
    GOOGLE_APP_ID: '1:000000000000:ios:0000000000000000',
  };
  const body = Object.entries(values).map(([key, value]) => `\t<key>${key}</key>\n\t<string>${value}</string>`).join('\n');
  const plist = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" ' +
    '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n' + body + '\n</dict>\n</plist>\n';
  // NepoLive's 'Copy Firebase Config' phase maps *-prod and *-prod_phase1 configurations to Firebase/prod.
  const firebaseEnv = flavor.startsWith('prod') ? 'prod' : flavor;
  for (const relative of ['ios/Runner/GoogleService-Info.plist', `ios/Runner/Firebase/${firebaseEnv}/GoogleService-Info.plist`]) {
    const destination = path.join(checkout, relative);
    fs.mkdirSync(path.dirname(destination), {recursive: true});
    under(checkout, path.dirname(destination));
    fs.writeFileSync(destination, plist, {mode: 0o600});
  }
}

async function build() {
  const bundleId = assertIOSBundleId(options.bundleId);
  if (process.platform !== 'darwin') throw Error('Local iOS builds require a Mac with Xcode');
  if (!/^lib\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.dart$/.test(options.entrypoint)) throw Error('Entrypoint must be a Dart source under lib/');
  const source = underWorkspace(path.resolve(options.source));
  const flutter = options.flutter ? fs.realpathSync(options.flutter) :
    process.env.FLUTTER_ROOT ? path.join(process.env.FLUTTER_ROOT, 'bin/flutter') : findTool('flutter');
  if (!flutter) throw Error('Flutter missing. Configure FLUTTER_ROOT or provide --flutter.');
  fs.accessSync(flutter, fs.constants.X_OK);
  const output = path.join(state, 'ios-builds');
  fs.mkdirSync(output, {recursive: true, mode: 0o700});
  const result = fs.mkdtempSync(path.join(output, 'local-mac-'));
  const checkout = fs.mkdtempSync(path.join(result, 'checkout-'));
  try {
    const stage = await run('python3', [path.join(root, 'scripts/phase-a/stage-flutter.py'), source, checkout, bundleId, 'ios'], {timeout: 120_000});
    if (stage.code !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(stage.stdout.trim())) throw Error('Could not export approved Flutter inputs');
    if (!fs.existsSync(path.join(checkout, options.entrypoint))) throw Error('Entrypoint missing from committed inputs');
    if (options.firebaseConfig === 'committed') copyCommittedFirebasePlists(source, stage.stdout.trim(), checkout, options.flavor);
    else writeSyntheticFirebasePlists(checkout, bundleId, options.flavor);
    if (overlay) await applyOverlay(overlay, checkout);
    const deps = await run(flutter, ['pub', 'get', '--offline', '--enforce-lockfile'], {cwd: checkout, timeout: 120_000});
    if (deps.code !== 0) throw Error('Could not hydrate locked Flutter dependencies from the local cache');
    const compilation = await run(flutter, ['build', 'ios', `--${options.buildMode}`, '--no-pub',
      ...deviceFlag[target], ...dartDefines, '--flavor', options.flavor, '--target', options.entrypoint],
    // Xcode 27's lipo takes one architecture per -verify_arch; Flutter 3.41 builds a two-architecture simulator
    // slice. Apple Silicon simulators need arm64 only. FLUTTER_XCODE_* variables become command-line build
    // settings, which apply to every target (pods too) and outrank the app's Podfile hooks.
    {cwd: checkout, timeout: 900_000, env: target === 'simulator' ? {FLUTTER_XCODE_ARCHS: 'arm64', FLUTTER_XCODE_ONLY_ACTIVE_ARCH: 'YES'} : undefined});
    if (compilation.code !== 0) {
      const log = path.join(output, 'last-failure.log');
      fs.writeFileSync(log, compilation.stdout + '\n--- stderr ---\n' + compilation.stderr, {mode: 0o600});
      throw Error(`Flutter iOS build failed; check the Xcode scheme and local dependencies (log: ${path.relative(root, log)})`);
    }
    const products = under(checkout, path.join(checkout, 'build', 'ios', target === 'simulator' ? 'iphonesimulator' : 'iphoneos'));
    const apps = fs.readdirSync(products, {withFileTypes: true}).filter(file => file.isDirectory() && file.name.endsWith('.app'));
    if (apps.length !== 1) throw Error('Flutter did not produce a single app bundle');
    if (target === 'physical-signed') {
      const signature = await run('/usr/bin/codesign', ['--verify', '--strict', path.join(products, apps[0].name)], {timeout: 60_000});
      if (signature.code !== 0) throw Error('Signed iOS app failed codesign verification');
    }
    const name = 'TestingAgent.app.zip';
    const artifact = path.join(result, name);
    const zip = await run('/usr/bin/ditto', ['-c', '-k', '--norsrc', '--keepParent', path.join(products, apps[0].name), artifact], {timeout: 120_000});
    if (zip.code !== 0) throw Error('Could not archive the built iOS app');
    verifyPackagedIosApp(artifact, bundleId, target);
    const {sha256, size} = await hashFile(artifact);
    fs.writeFileSync(path.join(result, 'build-artifact.json'), JSON.stringify({
      schemaVersion: 1,
      producer: 'local-mac',
      buildId: path.basename(result),
      flavor: options.flavor,
      bundleId,
      sourceCommit: stage.stdout.trim(),
      createdAt: new Date().toISOString(),
      files: [{name, sha256, bytes: size}],
    }, null, 2) + '\n', {mode: 0o600});
    const verification = verifyIosBuildDir(result, {base: root, allowedBundleIds: localIOSBundleIds});
    if (!verification.ok) throw Error('Build artifact verification failed: ' + verification.issues.join(', '));
    return result;
  } catch (error) {
    fs.rmSync(result, {recursive: true, force: true});
    throw error;
  } finally {
    removeOwnDerivedData(checkout);
    fs.rmSync(checkout, {recursive: true, force: true});
  }
}

/** Each staged checkout gets its own Xcode DerivedData folder (several GB). Remove only the ones whose workspace is this checkout. */
function removeOwnDerivedData(checkout: string) {
  const derived = path.join(process.env.HOME || '', 'Library/Developer/Xcode/DerivedData');
  if (!process.env.HOME || !fs.existsSync(derived)) return;
  for (const entry of fs.readdirSync(derived, {withFileTypes: true})) {
    if (!entry.isDirectory() || !entry.name.startsWith('Runner-')) continue;
    const info = path.join(derived, entry.name, 'info.plist');
    try {
      const workspace = execFileSync('/usr/bin/plutil', ['-extract', 'WorkspacePath', 'raw', '-o', '-', info],
        {encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore']}).trim();
      if (workspace.startsWith(checkout + path.sep)) fs.rmSync(path.join(derived, entry.name), {recursive: true, force: true});
    } catch {}
  }
}

try {
  console.log(await build());
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}

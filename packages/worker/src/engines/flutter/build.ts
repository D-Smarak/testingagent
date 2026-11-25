import fs from 'node:fs';
import path from 'node:path';
import {assertAllowlistedPackage} from '../../../../contracts/src/index.ts';
import {evidenceDir, hashFile, logEvidence, root, run, under} from '../../runtime.ts';
import {apkPackage} from '../install.ts';
import type {EngineContext} from '../types.ts';
import {flutterEnv, flutterExecutable, flutterTarget, stageFlutter} from './matrix.ts';

export function flutterApkOutput(checkout: string, flavor: string, mode: 'debug' | 'profile',
  result: {code: number; stderr: string; stdout: string}, gradleOutputExisted: boolean) {
  const name = `app-${flavor}-${mode}.apk`;
  const flutterOutput = path.join(checkout, 'build/app/outputs/flutter-apk', name);
  if (result.code === 0) return fs.existsSync(flutterOutput) ? {apk: under(checkout, flutterOutput), layout: 'flutter'} : undefined;
  // Some Android projects assemble the variant without copying it to Flutter's artifact discovery directory.
  if (mode !== 'profile' || result.code !== 1 || gradleOutputExisted ||
      !/^Gradle build failed to produce an \.apk file\./m.test(result.stderr + '\n' + result.stdout)) return undefined;
  const gradleOutput = path.join(checkout, 'android/app/build/outputs/apk', flavor, mode, name);
  if (!fs.existsSync(gradleOutput)) return undefined;
  const apk = under(checkout, gradleOutput);
  return fs.statSync(apk).isFile() ? {apk, layout: 'gradle'} : undefined;
}

export async function flutterBuild(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const target = flutterTarget(job);
  const defaultFlavor = Object.keys(target.flavors).find(Boolean);
  const flavorName = String(job.input?.flavor ?? defaultFlavor ?? '');
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(flavorName)) throw Error(`Invalid flavor name '${flavorName}'`);
  const mode = job.input?.mode ?? 'debug';
  if (mode !== 'debug' && mode !== 'profile') throw Error('Local Flutter builds support debug or profile mode');
  const flavor = target.flavors[flavorName];
  const overlay = target.buildOverlay;
  // Package, entrypoint and overlay come from the reviewed manifest; the package must still be on the exact allowlist.
  if (!flavor || !overlay) throw Error(`Build requires a manifest flavor '${flavorName}' and a reviewed build overlay`);
  assertAllowlistedPackage(flavor.packageName);
  if (!/^lib\/[A-Za-z0-9_/]+\.dart$/.test(flavor.entrypoint) || flavor.entrypoint.includes('..')) throw Error('Flutter entrypoint must be a Dart file under lib/');
  const origin = new URL(job.environment.config.origin);
  if (origin.protocol !== 'https:' || !['localhost', '127.0.0.1'].includes(origin.hostname) ||
      origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw Error('Flutter development build requires a loopback HTTPS origin');
  }
  const certificate = job.environment.config.tls?.pinnedSha256 ?? job.input?.pinnedSha256;
  if (typeof certificate !== 'string' || !/^[a-f0-9]{64}$/.test(certificate)) {
    return {status: 'blocked' as const, summary: 'Provide the local HTTPS certificate SHA-256 before building', evidence: []};
  }
  const flutter = flutterExecutable(target);
  const dir = evidenceDir(job.id);
  const patch = under(path.join(root, 'targets'), path.resolve(root, overlay.patch));
  const checkout = fs.mkdtempSync(path.join(dir, 'checkout-'));
  try {
    const commit = await stageFlutter(job, target, checkout, signal, flavor.packageName);
    const overlayHash = await hashFile(patch);
    if (overlayHash.sha256 !== overlay.sha256) throw Error('Flutter overlay SHA-256 does not match the manifest');
    const localPatch = path.join(checkout, 'testingagent.patch');
    fs.copyFileSync(patch, localPatch, fs.constants.COPYFILE_EXCL);
    if ((await hashFile(localPatch)).sha256 !== overlay.sha256) throw Error('Flutter overlay changed before staging');
    const applied = await run('git', ['apply', '--unidiff-zero', '--whitespace=error', localPatch],
      {cwd: checkout, signal, env: {GIT_CEILING_DIRECTORIES: path.dirname(checkout)}});
    if (applied.code) throw Error('Reviewed Flutter overlay does not match the committed source');
    for (const file of overlay.files) {
      const source = under(path.join(root, 'targets'), path.resolve(root, file.from));
      if (file.sha256 && (await hashFile(source)).sha256 !== file.sha256) throw Error('Overlay file SHA-256 does not match the manifest: ' + file.from);
      const destination = path.join(checkout, file.to.replaceAll('{flavor}', flavorName));
      fs.mkdirSync(path.dirname(destination), {recursive: true});
      // The destination may not exist yet: confine its (real) parent directory to the checkout.
      under(checkout, path.dirname(destination));
      fs.copyFileSync(source, destination);
    }
    const googleServices = {
      project_info: {project_number: '000000000000', project_id: 'testingagent-local'},
      client: [{client_info: {
        mobilesdk_app_id: '1:000000000000:android:0000000000000000',
        android_client_info: {package_name: flavor.packageName},
      }, api_key: [{current_key: 'SYNTHETIC_TESTINGAGENT_KEY'}]}],
      configuration_version: '1',
    };
    // A synthetic Firebase config keeps the Gradle plugin happy without any real project credentials.
    const servicesDir = path.join(checkout, 'android/app/src', flavorName);
    fs.mkdirSync(servicesDir, {recursive: true});
    fs.writeFileSync(path.join(servicesDir, 'google-services.json'), JSON.stringify(googleServices));
    ctx.guard?.assertValid();
    const deps = await run(flutter, ['pub', 'get', '--offline', '--enforce-lockfile'], {cwd: checkout, timeout: 120_000, signal, env: flutterEnv});
    if (deps.code) return {status: 'blocked' as const, summary: 'Flutter dependencies are unavailable for the locked source', evidence: [await logEvidence(dir, 'flutter-pub.log', deps.stdout + deps.stderr)]};
    const gradlew = path.join(checkout, 'android/gradlew');
    const wrapperCache = path.resolve(path.dirname(flutter), 'cache/artifacts/gradle_wrapper');
    if (!fs.existsSync(gradlew)) fs.copyFileSync(path.join(wrapperCache, 'gradlew'), gradlew);
    const jar = path.join(checkout, 'android/gradle/wrapper/gradle-wrapper.jar');
    if (!fs.existsSync(jar)) fs.copyFileSync(path.join(wrapperCache, 'gradle/wrapper/gradle-wrapper.jar'), jar);
    const wrapper = fs.readFileSync(gradlew, 'utf8');
    if (!wrapper.startsWith('#!/')) throw Error('Expected a Unix Gradle wrapper');
    // A persistent Gradle JVM can keep several GiB resident after the job releases its worker lane.
    fs.writeFileSync(gradlew, wrapper.replace('\n', '\nset -- --offline --no-daemon "$@"\n'));
    fs.chmodSync(gradlew, 0o700);
    const webSocket = origin.origin.replace(/^https:/, 'wss:');
    const gradleOutputExisted = fs.existsSync(path.join(checkout, 'android/app/build/outputs/apk', flavorName, mode, `app-${flavorName}-${mode}.apk`));
    ctx.guard?.assertValid();
    const result = await run(flutter, ['build', 'apk', '--' + mode, '--flavor', flavorName, '--no-pub', '-t', flavor.entrypoint,
      ...(target.androidPlatforms ? ['--target-platform', target.androidPlatforms.join(',')] : []),
      '--dart-define=TA_ORIGIN=' + origin.origin, '--dart-define=TA_WS_ORIGIN=' + webSocket, '--dart-define=TA_CERT_SHA256=' + certificate,
      '--dart-define=TA_RUN_ID=' + job.id], {cwd: checkout, timeout: 720_000, signal, env: flutterEnv});
    const log = await logEvidence(dir, 'flutter-build.log', result.stdout + '\n' + result.stderr);
    const output = flutterApkOutput(checkout, flavorName, mode, result, gradleOutputExisted);
    if (!output) return {status: 'blocked' as const, summary: 'Flutter could not produce the local APK', evidence: [log], details: {sourceCommit: commit}};
    const {apk, layout: artifactLayout} = output;
    if (await apkPackage(apk, signal) !== flavor.packageName) throw Error('Built APK package does not match the manifest flavor package');
    const audit = await run('python3', [path.join(root, 'scripts/phase-a/apk-environment.py'), apk, flavor.packageName], {timeout: 15000, signal});
    if (audit.code) throw Error('The local APK failed synthetic environment verification');
    signal?.throwIfAborted();
    const digest = await hashFile(apk);
    const apkFile = `${target.id.replace(/[^a-z0-9-]/gi, '-')}-${flavorName}${mode === 'profile' ? '-profile' : ''}.apk`;
    const destination = path.join(dir, apkFile);
    fs.copyFileSync(apk, destination, fs.constants.COPYFILE_EXCL);
    const details = {sourceCommit: commit, sha256: digest.sha256, bytes: digest.size, packageName: flavor.packageName, flavor: flavorName, mode, apkFile,
      origin: origin.origin, pinnedSha256: certificate, syntheticEnvironmentVerified: true, artifactLayout};
    return {status: 'passed' as const, summary: `Built and verified the local ${flavorName} APK for ${flavor.packageName}`, evidence: [log, await logEvidence(dir, 'build-identity.json', JSON.stringify(details))], details};
  } finally {
    fs.rmSync(checkout, {recursive: true, force: true});
  }
}

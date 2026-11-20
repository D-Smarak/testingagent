import fs from 'node:fs';
import path from 'node:path';
import {evidenceDir, hashFile, logEvidence, root, run, under} from '../../runtime.ts';
import {apkPackage} from '../install.ts';
import type {EngineContext} from '../types.ts';
import {flutterEnv, flutterExecutable, flutterTarget, stageFlutter} from './matrix.ts';

export async function flutterBuild(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const target = flutterTarget(job);
  const flavor = target.flavors.dev;
  const overlay = target.buildOverlay;
  if (!flavor || flavor.packageName !== 'com.nepolive.nepo_live.dev' || flavor.entrypoint !== 'lib/main_dev.dart' ||
      !overlay || job.input?.flavor && job.input.flavor !== 'dev') throw Error('Build requires the reviewed NepoLive dev overlay');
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
    const commit = await stageFlutter(job, target, checkout, signal);
    const overlayHash = await hashFile(patch);
    if (overlayHash.sha256 !== overlay.sha256) throw Error('Flutter overlay SHA-256 does not match the manifest');
    const localPatch = path.join(checkout, 'testingagent.patch');
    fs.copyFileSync(patch, localPatch, fs.constants.COPYFILE_EXCL);
    if ((await hashFile(localPatch)).sha256 !== overlay.sha256) throw Error('Flutter overlay changed before staging');
    const applied = await run('git', ['apply', '--unidiff-zero', '--whitespace=error', localPatch],
      {cwd: checkout, signal, env: {GIT_CEILING_DIRECTORIES: path.dirname(checkout)}});
    if (applied.code) throw Error('Reviewed Flutter overlay does not match the committed source');
    fs.copyFileSync(under(path.join(root, 'targets'), path.join(path.dirname(patch), 'testingagent_transport.dart')),
      path.join(checkout, 'lib/testingagent_transport.dart'), fs.constants.COPYFILE_EXCL);
    const googleServices = {
      project_info: {project_number: '000000000000', project_id: 'testingagent-local'},
      client: [{client_info: {
        mobilesdk_app_id: '1:000000000000:android:0000000000000000',
        android_client_info: {package_name: flavor.packageName},
      }, api_key: [{current_key: 'SYNTHETIC_TESTINGAGENT_KEY'}]}],
      configuration_version: '1',
    };
    fs.writeFileSync(path.join(checkout, 'android/app/src/dev/google-services.json'), JSON.stringify(googleServices));
    fs.copyFileSync(under(path.join(root, 'targets'), path.join(path.dirname(patch), 'AndroidManifest.xml')),
      path.join(checkout, 'android/app/src/dev/AndroidManifest.xml'));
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
    fs.writeFileSync(gradlew, wrapper.replace('\n', '\nset -- --offline "$@"\n'));
    fs.chmodSync(gradlew, 0o700);
    const webSocket = origin.origin.replace(/^https:/, 'wss:');
    ctx.guard?.assertValid();
    const result = await run(flutter, ['build', 'apk', '--debug', '--flavor', 'dev', '--no-pub', '-t', flavor.entrypoint,
      ...(target.androidPlatforms ? ['--target-platform', target.androidPlatforms.join(',')] : []),
      '--dart-define=TA_ORIGIN=' + origin.origin, '--dart-define=TA_WS_ORIGIN=' + webSocket, '--dart-define=TA_CERT_SHA256=' + certificate,
      '--dart-define=TA_RUN_ID=' + job.id], {cwd: checkout, timeout: 720_000, signal, env: flutterEnv});
    const log = await logEvidence(dir, 'flutter-build.log', result.stdout + '\n' + result.stderr);
    if (result.code) return {status: 'blocked' as const, summary: 'Flutter could not compile the local dev APK', evidence: [log], details: {sourceCommit: commit}};
    const apk = path.join(checkout, 'build/app/outputs/flutter-apk/app-dev-debug.apk');
    if (await apkPackage(apk, signal) !== flavor.packageName) throw Error('Built APK package does not match the allowed dev package');
    const audit = await run('python3', [path.join(root, 'scripts/phase-a/apk-environment.py'), apk, flavor.packageName], {timeout: 15000, signal});
    if (audit.code) throw Error('The local APK failed synthetic environment verification');
    signal?.throwIfAborted();
    const digest = await hashFile(apk);
    const destination = path.join(dir, 'nepolive-dev.apk');
    fs.copyFileSync(apk, destination, fs.constants.COPYFILE_EXCL);
    const details = {sourceCommit: commit, sha256: digest.sha256, bytes: digest.size, packageName: flavor.packageName,
      origin: origin.origin, pinnedSha256: certificate, syntheticEnvironmentVerified: true};
    return {status: 'passed' as const, summary: 'Built and verified the local NepoLive dev APK', evidence: [log, await logEvidence(dir, 'build-identity.json', JSON.stringify(details))], details};
  } finally {
    fs.rmSync(checkout, {recursive: true, force: true});
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {decideImportPackage, environmentDecision, importIdentity, parseBadging, scanApkEnvironment} from '../../packages/worker/src/engines/flutter/apk-import.ts';
import {inspectBuildChunk, safeBuildName, MAX_BUILD_BYTES} from '../../apps/coordinator/src/routes/builds.ts';
import {laneOf, ENGINE_POLICY} from '../../packages/contracts/src/index.ts';

function makeApk(entries: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apk-import-'));
  const file = path.join(dir, 'app.apk');
  const r = spawnSync('python3', ['-I', '-c', 'import sys,json,zipfile\nz=zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED)\nfor k,v in json.loads(sys.argv[2]).items(): z.writestr(k,v)\nz.close()', file, JSON.stringify(entries)]);
  assert.equal(r.status, 0);
  return file;
}
const ORIGIN = 'https://localhost:8443';

test('apk-import is a registered observe engine in the heavy lane', () => {
  assert.equal(ENGINE_POLICY['apk-import'], 'observe');
  assert.equal(laneOf('apk-import'), 'heavy');
});

test('scanner finds the origin in flutter assets and libapp.so, and reports forbidden hosts', async () => {
  const pad = 'x'.repeat(5000);
  const ok = makeApk({'assets/flutter_assets/kernel_blob.bin': pad + 'TA_ORIGIN=' + ORIGIN + pad, 'lib/arm64-v8a/libapp.so': 'zzz', 'classes.dex': 'api.evil.example'});
  const a = await scanApkEnvironment(ok, {origin: ORIGIN, hosts: ['api.evil.example']});
  assert.equal(a.originFound, true);
  assert.deepEqual(a.forbiddenHosts, [], 'hosts outside flutter_assets/libapp.so are not scanned');
  assert.deepEqual(environmentDecision(a, ORIGIN), {ok: true});

  const inLib = makeApk({'lib/arm64-v8a/libapp.so': 'a\0' + ORIGIN + '\0api.evil.example/v1'});
  const b = await scanApkEnvironment(inLib, {origin: ORIGIN, hosts: ['api.evil.example', 'other.example']});
  assert.equal(b.originFound, true);
  assert.deepEqual(b.forbiddenHosts, ['api.evil.example']);
  const d = environmentDecision(b, ORIGIN);
  assert.equal(d.ok, false);
  assert.match((d as any).reason, /api\.evil\.example/);
});

test('both scanners find a forbidden host that is named with its port', async () => {
  const apk = makeApk({'lib/arm64-v8a/libapp.so': ORIGIN + '\0http://api.example.com:8000/v1\0http://localhost:9000\0https://pay.example.com/v1'});
  const hosts = ['api.example.com:8000', 'api.example.com:8001', '127.0.0.1:9000', '127.0.0.1:9001', 'pay.example.com:443'], hit = ['api.example.com:8000', '127.0.0.1:9000', 'pay.example.com:443'];
  assert.deepEqual((await scanApkEnvironment(apk, {origin: ORIGIN, hosts})).forbiddenHosts, hit);
  const spec = path.join(path.dirname(apk), 'spec.json');
  fs.writeFileSync(spec, JSON.stringify({hosts}));
  const audit = spawnSync('python3', ['-I', 'scripts/phase-a/apk-scan.py', apk, spec], {encoding: 'utf8'});
  assert.deepEqual(JSON.parse(audit.stdout).hosts.map((h: any) => h.host), hit);
});

test('scanner rejects a build that does not mention the local stack', async () => {
  const apk = makeApk({'assets/flutter_assets/kernel_blob.bin': 'https://staging.example.com/api', 'lib/x86_64/libapp.so': 'nothing'});
  const scan = await scanApkEnvironment(apk, {origin: ORIGIN, hosts: []});
  assert.equal(scan.originFound, false);
  const d = environmentDecision(scan, ORIGIN);
  assert.equal(d.ok, false);
  assert.equal((d as any).reason, `This build does not point at the local test stack (${ORIGIN}).`);
});

test('scanner matches across chunk boundaries and UTF-16 strings', async () => {
  const origin16 = Buffer.from(ORIGIN, 'utf16le').toString('latin1');
  const apk = makeApk({'assets/flutter_assets/a.bin': 'q' + origin16 + 'q'});
  assert.equal((await scanApkEnvironment(apk, {origin: ORIGIN, hosts: []})).originFound, true);
});

test('package decision: production rejected, allowlist and flavor required', () => {
  const flavors = ['com.nepolive.nepo_live.dev', 'com.nepolive.nepo_live.stg'];
  const prod = decideImportPackage('com.nepolive.nepo_live', flavors);
  assert.equal(prod.ok, false);
  assert.match((prod as any).reason, /production app \(com\.nepolive\.nepo_live\)\. TestingAgent only runs dev or staging builds\./);
  assert.equal(decideImportPackage('com.other.app', flavors).ok, false);
  assert.equal(decideImportPackage(undefined, flavors).ok, false);
  assert.equal(decideImportPackage('internal.testingagent.pilot', flavors).ok, false, 'allowlisted but not a flavor of this target');
  assert.deepEqual(decideImportPackage('com.nepolive.nepo_live.dev', flavors), {ok: true});
  assert.deepEqual(decideImportPackage('com.nepolive.nepo_live.stg', flavors), {ok: true});
});

test('identity file carries every field the mobile identity checks read', () => {
  const id = importIdentity({sha256: 'a'.repeat(64), bytes: 10, packageName: 'com.nepolive.nepo_live.dev', flavor: 'dev', origin: ORIGIN, pinnedSha256: 'b'.repeat(64), fileName: 'app-dev.apk', abis: ['arm64-v8a'], versionName: '1.4.0', versionCode: '9', uploadId: 'u'});
  assert.equal(id.syntheticEnvironmentVerified, true);
  assert.equal(id.sha256, 'a'.repeat(64));
  assert.equal(id.packageName, 'com.nepolive.nepo_live.dev');
  assert.equal(id.origin, ORIGIN);
  assert.equal(id.pinnedSha256, 'b'.repeat(64));
  assert.equal(id.source, 'upload');
  assert.equal(id.mode, 'uploaded');
  assert.deepEqual(id.abis, ['arm64-v8a']);
});

test('aapt badging parsing', () => {
  assert.deepEqual(parseBadging("package: name='a.b' versionCode='12' versionName='1.4.0' platformBuildVersionName='14'\nsdkVersion:'24'"), {versionName: '1.4.0', versionCode: '12'});
  assert.deepEqual(parseBadging('nothing'), {versionName: undefined, versionCode: undefined});
});

test('coordinator upload guards: ZIP magic, size cap, file name', () => {
  const head = () => ({buf: Buffer.alloc(0)});
  assert.doesNotThrow(() => inspectBuildChunk(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2]), 0, head()));
  assert.throws(() => inspectBuildChunk(Buffer.from('MZ\x90\x00rest'), 0, head()), /not an APK/);
  const split = head();
  inspectBuildChunk(Buffer.from([0x50, 0x4b]), 0, split);
  assert.throws(() => inspectBuildChunk(Buffer.from([0x00, 0x00]), 2, split), /not an APK/);
  assert.throws(() => inspectBuildChunk(Buffer.from([0x50, 0x4b, 0x03, 0x04]), MAX_BUILD_BYTES, head()), /1\.5 GB/);
  assert.equal(safeBuildName('../../x/app dev.APK'), 'app_dev.APK');
  assert.throws(() => safeBuildName('app.exe'), /\.apk/);
});

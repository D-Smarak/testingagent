import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {FIXTURE_PACKAGE, checkBuildIdentity, fixtureHttpLaneDecision, fixtureIdentityTransport, loopbackHttpOrigin} from '../../packages/contracts/src/index.ts';
import {apkImport} from '../../packages/worker/src/engines/flutter/apk-import.ts';
import {root} from '../../packages/worker/src/config.ts';

/**
 * W10 X2.4/X8: the fixture's loopback-HTTP lane lets `apk-import` → `mobile-explore` run the bench fixture through the
 * coordinator. It must be the narrowest possible exception: local lane, plain-HTTP loopback origin with a port, every
 * flavor the fixture package, APK sha256 still pinned. NepoLive projects, staging and production never qualify.
 */

const fixtureProject = JSON.parse(fs.readFileSync(path.join(root, 'targets/ta-bench-mobile/project.json'), 'utf8'));
const nepoliveProject = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
const flavorsOf = (p: any) => Object.values(p.targets.find((t: any) => t.kind === 'flutter').flavors).map((f: any) => f.packageName as string);
const ok = {environmentKind: 'local', origin: 'http://127.0.0.1:18490', flavorPackages: [FIXTURE_PACKAGE], packageName: FIXTURE_PACKAGE};

test('fixture lane: the registered fixture project (local, http://127.0.0.1:18490, pilot package) qualifies', () => {
  const env = fixtureProject.environments.find((e: any) => e.name === 'local');
  const d = fixtureHttpLaneDecision({environmentKind: env.kind, origin: env.origin, flavorPackages: flavorsOf(fixtureProject), packageName: FIXTURE_PACKAGE});
  assert.deepEqual(d, {allowed: true, origin: 'http://127.0.0.1:18490'});
  assert.equal(fixtureHttpLaneDecision({...ok, origin: 'http://localhost:18490'}).allowed, true);
});

test('fixture lane: NepoLive projects are refused, whatever their origin, lane or package', () => {
  const pkgs = flavorsOf(nepoliveProject);
  assert.ok(pkgs.length && pkgs.every(p => p.startsWith('com.nepolive.')));
  for (const packageName of [...pkgs, 'com.nepolive.nepo_live.stg', 'com.nepolive.nepo_live', FIXTURE_PACKAGE]) {
    const d = fixtureHttpLaneDecision({environmentKind: 'local', origin: 'http://127.0.0.1:18490', flavorPackages: pkgs, packageName});
    assert.equal(d.allowed, false, packageName);
  }
  // A project mixing the fixture with a NepoLive flavor does not qualify either.
  assert.equal(fixtureHttpLaneDecision({...ok, flavorPackages: [FIXTURE_PACKAGE, 'com.nepolive.nepo_live.dev']}).allowed, false);
  assert.equal(fixtureHttpLaneDecision({...ok, flavorPackages: []}).allowed, false);
  // The job package must be the fixture package even when the flavors are.
  assert.equal(fixtureHttpLaneDecision({...ok, packageName: 'com.nepolive.nepo_live.dev'}).allowed, false);
});

test('fixture lane: staging, qa-clone and production lanes are refused; only local qualifies', () => {
  for (const environmentKind of ['staging', 'staging-live', 'qa-clone', 'production', 'prod', '', null, undefined])
    assert.equal(fixtureHttpLaneDecision({...ok, environmentKind}).allowed, false, String(environmentKind));
});

test('fixture lane: only a plain-HTTP loopback origin with an explicit port and nothing else', () => {
  for (const origin of ['https://127.0.0.1:18490', 'http://10.0.0.5:18490', 'http://example.com:18490', 'http://127.0.0.1', 'http://127.0.0.1:18490/api',
    'http://u:p@127.0.0.1:18490', 'http://127.0.0.1:18490/?x=1', 'http://127.0.0.1:18490/#f', 'http://[::1]:18490', 'http://127.0.0.2:18490', 'file:///tmp', 'not a url', 42]) {
    assert.equal(loopbackHttpOrigin(origin), undefined, String(origin));
    assert.equal(fixtureHttpLaneDecision({...ok, origin}).allowed, false, String(origin));
  }
  assert.equal(loopbackHttpOrigin('http://127.0.0.1:18490/')?.origin, 'http://127.0.0.1:18490');
});

test('build identity: the fixture identity is pinned by APK sha256 and carries no certificate; HTTPS rules are unchanged', () => {
  const sha = 'a'.repeat(64), cert = 'c'.repeat(64);
  const fixtureId = {sha256: sha, packageName: FIXTURE_PACKAGE, origin: 'http://127.0.0.1:18490', syntheticEnvironmentVerified: true, ...fixtureIdentityTransport()};
  const want = {buildSha256: sha, packageName: FIXTURE_PACKAGE, origin: 'http://127.0.0.1:18490', fixtureLane: true};
  assert.deepEqual(checkBuildIdentity(fixtureId, want), {ok: true});
  assert.equal(checkBuildIdentity({...fixtureId, sha256: 'b'.repeat(64)}, want).ok, false, 'another APK');
  assert.equal(checkBuildIdentity({...fixtureId, packageName: 'com.nepolive.nepo_live.dev'}, want).ok, false);
  assert.equal(checkBuildIdentity({...fixtureId, origin: 'http://127.0.0.1:18491'}, want).ok, false);
  assert.equal(checkBuildIdentity({...fixtureId, syntheticEnvironmentVerified: false}, want).ok, false);
  assert.equal(checkBuildIdentity({...fixtureId, pinnedSha256: cert}, want).ok, false, 'a fixture identity never carries a pin');
  assert.equal(checkBuildIdentity({...fixtureId, transport: undefined}, want).ok, false, 'an HTTPS identity is not a fixture identity');
  assert.equal(checkBuildIdentity(undefined, want).ok, false);
  // HTTPS lane (every NepoLive project): the pin must match the live certificate, and a loopback-http build is refused.
  const httpsId = {sha256: sha, packageName: 'com.nepolive.nepo_live.dev', origin: 'https://localhost:8443', syntheticEnvironmentVerified: true, pinnedSha256: cert};
  const httpsWant = {buildSha256: sha, packageName: 'com.nepolive.nepo_live.dev', origin: 'https://localhost:8443', fixtureLane: false};
  assert.deepEqual(checkBuildIdentity(httpsId, {...httpsWant, liveCertificateSha256: cert}), {ok: true});
  assert.equal(checkBuildIdentity(httpsId, {...httpsWant, liveCertificateSha256: 'd'.repeat(64)}).ok, false);
  assert.equal(checkBuildIdentity(httpsId, httpsWant).ok, false, 'no live certificate, no pass');
  assert.equal(checkBuildIdentity({...httpsId, ...fixtureIdentityTransport()}, {...httpsWant, liveCertificateSha256: cert}).ok, false);
});

test('apk-import: a NepoLive project on a plain-HTTP origin is still refused before anything is downloaded', async () => {
  const flutter = nepoliveProject.targets.find((t: any) => t.kind === 'flutter');
  const job = {id: '00000000-0000-4000-8000-0000000000a1', project: {...nepoliveProject}, target_id: null,
    environment: {name: flutter.environment, kind: 'local', config: {origin: 'http://127.0.0.1:18490'}},
    input: {uploadId: '00000000-0000-4000-8000-0000000000b2', sha256: 'e'.repeat(64), size: 1024, fileName: 'app.apk'}};
  const r = await apkImport(job);
  assert.equal(r.status, 'blocked');
  assert.match(r.summary, /no loopback HTTPS origin/);
  // And the fixture project on a staging-kind environment never reaches the worker's Flutter path at all.
  const staged = {...job, project: fixtureProject, environment: {name: 'local', kind: 'staging', config: {origin: 'http://127.0.0.1:18490'}}};
  const r2 = await apkImport(staged);
  assert.equal(r2.status, 'blocked');
  assert.match(r2.summary, /local environment/);
});

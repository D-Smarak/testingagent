import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import tls from 'node:tls';
import {EXPLICITLY_FORBIDDEN_PACKAGES, fixtureHttpLaneDecision, fixtureIdentityTransport, isAllowlistedPackage, stagingHttpsOrigin, stagingIdentityFields, stagingLaneDecision, type EngineResult} from '../../../../contracts/src/index.ts';
import {downloadBuildUpload, evidenceDir, hashFile, logEvidence, root, run} from '../../runtime.ts';
import {apkBadging} from '../install.ts';
import type {EngineContext} from '../types.ts';
import {flutterEngineAbis} from './build-artifact.ts';
import {flutterTarget} from './matrix.ts';

/**
 * apk-import (policy class `observe`, no device, no model): bring an APK built elsewhere (another machine, CI) into the
 * same identity record a local flutter-build produces, so mobile jobs can reference it by buildJobId + sha256. The
 * downstream identity checks (mobile.ts / explore.ts) are unchanged; this engine only decides whether the upload may
 * earn that identity: allowlisted flavor package, and a bundle that points at the local test stack only.
 *
 * W11 (D-36) staging lane: on an environment of kind `staging` the same upload is checked against the environment's
 * public HTTPS origin instead (no loopback certificate, nothing injected) and earns a staging identity
 * (`stagingIdentityFields`: `syntheticEnvironmentVerified: false`, no pin), which only a staging job accepts.
 */
export const MAX_UPLOAD_BYTES = 1.5 * 1024 ** 3;

export type ImportDecision = {ok: true} | {ok: false; reason: string};

/** Exact allowlist AND one of the project target's flavor packages. The production app gets its own plain message. */
export function decideImportPackage(pkg: string | undefined, flavorPackages: string[]): ImportDecision {
  if (!pkg) return {ok: false, reason: 'Could not read the package name from this APK.'};
  if ((EXPLICITLY_FORBIDDEN_PACKAGES as readonly string[]).includes(pkg)) return {ok: false, reason: `This is the production app (${pkg}). TestingAgent only runs dev or staging builds.`};
  if (!isAllowlistedPackage(pkg)) return {ok: false, reason: `Package ${pkg} is not allowed. TestingAgent only runs the pilot, dev or staging app.`};
  if (!flavorPackages.includes(pkg)) return {ok: false, reason: `Package ${pkg} is not a flavor of this project's Flutter target (${flavorPackages.join(', ') || 'none configured'}).`};
  return {ok: true};
}

export type EnvScan = {originFound: boolean; pinFound: boolean; forbiddenHosts: string[]; entries: number; scanned: number; bytesScanned: number};

/** Stream the bundled Flutter assets and libapp.so for the environment origin and forbidden hosts (python3 -I, no extraction). */
export async function scanApkEnvironment(apk: string, spec: {origin: string; hosts: string[]; pin?: string}, signal?: AbortSignal, scanner = path.join(root, 'scripts/phase-a/apk-origin-scan.py')): Promise<EnvScan> {
  const specFile = apk + '.scan.json';
  fs.writeFileSync(specFile, JSON.stringify(spec), {mode: 0o600});
  try {
    const r = await run('python3', ['-I', scanner, apk, specFile], {timeout: 900_000, signal});
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1) || '{}');
    if (r.code !== 0 || out.error) throw Error('APK environment scan failed' + (out.error ? ': ' + out.error : ''));
    return out;
  } finally {
    fs.rmSync(specFile, {force: true});
  }
}

export function environmentDecision(scan: EnvScan, origin: string, lane: 'local' | 'staging' = 'local'): ImportDecision {
  if (!scan.originFound) return {ok: false, reason: lane === 'staging' ? `This build does not point at the staging server (${origin}).` : `This build does not point at the local test stack (${origin}).`};
  if (scan.forbiddenHosts.length) return {ok: false, reason: `This build references external hosts that are forbidden for test runs (${scan.forbiddenHosts.join(', ')}).`};
  return {ok: true};
}

export function parseBadging(text: string) {
  const head = text.match(/^package: (.*)$/m)?.[1] ?? '';
  return {versionName: head.match(/versionName='([^']*)'/)?.[1], versionCode: head.match(/versionCode='([^']*)'/)?.[1]};
}

/** The record resolveVerifiedApk/locateBuildApk read: same fields as a flutter-build, plus the upload provenance. */
export function importIdentity(f: {sha256: string; bytes: number; packageName: string; flavor?: string; origin: string; pinnedSha256: string; fileName: string; abis: string[]; versionName?: string; versionCode?: string; uploadId: string}) {
  return {sha256: f.sha256, bytes: f.bytes, packageName: f.packageName, flavor: f.flavor, mode: 'uploaded', apkFile: 'app.apk', origin: f.origin, pinnedSha256: f.pinnedSha256,
    syntheticEnvironmentVerified: true, source: 'upload', fileName: f.fileName, abis: f.abis, versionName: f.versionName, versionCode: f.versionCode, uploadId: f.uploadId};
}

function loopbackCertificate(origin: URL) {
  return new Promise<string>((resolve, reject) => {
    const socket = tls.connect({host: '127.0.0.1', port: Number(origin.port || 443), rejectUnauthorized: false, servername: 'localhost'});
    socket.setTimeout(5000, () => socket.destroy(Error('Local target HTTPS is unavailable')));
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      socket.destroy();
      if (!cert.raw) reject(Error('Local HTTPS certificate is unavailable'));
      else resolve(crypto.createHash('sha256').update(cert.raw).digest('hex'));
    });
  });
}

const blocked = (summary: string, evidence: EngineResult['evidence'] = [], details: Record<string, unknown> = {}): EngineResult => ({status: 'blocked', summary, evidence, details: {source: 'upload', mode: 'uploaded', reason: summary, ...details}});

export async function apkImport(job: any, signal?: AbortSignal, ctx: EngineContext = {}): Promise<EngineResult> {
  const input = job.input ?? {};
  const uploadId = String(input.uploadId ?? ''), sha256 = String(input.sha256 ?? ''), fileName = String(input.fileName ?? 'app.apk');
  const size = Number(input.size);
  if (!/^[a-f0-9-]{36}$/.test(uploadId) || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size <= 0 || size > MAX_UPLOAD_BYTES)
    return blocked('The upload record is incomplete; upload the build again.');
  let target;
  try { target = flutterTarget(job); } catch (e: any) { return blocked(String(e.message ?? e)); }
  let origin: URL;
  // W10: the fixture's loopback-HTTP lane (local environment, every flavor internal.testingagent.pilot). Every other
  // project keeps the loopback-HTTPS origin and certificate pin below, unchanged.
  const flavorPackages = Object.values(target.flavors).map(f => f!.packageName);
  const fixtureLane = fixtureHttpLaneDecision({environmentKind: job.environment?.kind, origin: job.environment?.config?.origin, flavorPackages, packageName: flavorPackages[0]});
  // W11: a staging environment (flutterTarget already limited it to this engine) needs a public HTTPS origin.
  const staging = job.environment?.kind === 'staging';
  if (staging && !stagingHttpsOrigin(job.environment?.config?.origin)) return blocked('This staging environment has no public https:// origin, so a build cannot be checked against it.');
  try {
    origin = new URL(job.environment.config.origin);
    if (!fixtureLane.allowed && !staging && (origin.protocol !== 'https:' || !['localhost', '127.0.0.1'].includes(origin.hostname) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash)) throw Error();
  } catch { return blocked('This environment has no loopback HTTPS origin, so a build cannot be checked against it.'); }

  const dir = evidenceDir(job.id);
  const apk = path.join(dir, 'app.apk');
  fs.rmSync(apk, {force: true});
  const got = await downloadBuildUpload(job, apk, {signal, maxBytes: size});
  ctx.guard?.assertValid();
  const digest = await hashFile(apk);
  if (got !== size || digest.sha256 !== sha256 || digest.size !== size) {
    fs.rmSync(apk, {force: true});
    return blocked('The uploaded file did not match its checksum; upload it again.');
  }

  let badging: string;
  try { badging = await apkBadging(apk, signal); } catch { return blocked('This file is not a readable Android APK.', [], {sha256}); }
  const pkg = badging.match(/package: name='([^']+)'/)?.[1];
  const flavors = Object.entries(target.flavors).map(([name, f]) => ({name, packageName: f!.packageName}));
  const pkgDecision = decideImportPackage(pkg, flavors.map(f => f.packageName));
  if (!pkgDecision.ok) return blocked(pkgDecision.reason, [], {sha256, packageName: pkg});
  if (staging) {
    const lane = stagingLaneDecision({environmentKind: job.environment?.kind, engine: 'apk-import', origin: origin.origin, flavorPackages: flavors.map(f => f.packageName), packageName: pkg});
    if (!lane.allowed) return blocked(lane.reason, [], {sha256, packageName: pkg});
  }

  let pinnedSha256: string | null = null;
  if (!fixtureLane.allowed && !staging) {
    try { pinnedSha256 = await loopbackCertificate(origin); } catch { return blocked(`The local test stack (${origin.origin}) is not reachable, so the build cannot be pinned to it. Start the stack and upload again.`, [], {sha256, packageName: pkg}); }
  }
  const hosts: string[] = (job.environment?.config?.forbiddenExternalHosts ?? []).filter((h: unknown) => typeof h === 'string');
  const scan = await scanApkEnvironment(apk, {origin: origin.origin, hosts, ...(pinnedSha256 ? {pin: pinnedSha256} : {})}, signal);
  const envDecision = environmentDecision(scan, origin.origin, staging ? 'staging' : 'local');
  const scanLog = await logEvidence(dir, 'apk-import-scan.json', JSON.stringify({sha256, packageName: pkg, origin: origin.origin, ...scan}, null, 2));
  if (!envDecision.ok) return blocked(envDecision.reason, [scanLog], {sha256, packageName: pkg});

  const abis = flutterEngineAbis(apk);
  const {versionName, versionCode} = parseBadging(badging);
  const identity = {...importIdentity({sha256, bytes: size, packageName: pkg!, flavor: flavors.find(f => f.packageName === pkg)?.name, origin: origin.origin, pinnedSha256: pinnedSha256 ?? '', fileName, abis, versionName, versionCode, uploadId}),
    ...(fixtureLane.allowed ? fixtureIdentityTransport() : {}), ...(staging ? stagingIdentityFields(origin.origin) : {})};
  const identityEvidence = await logEvidence(dir, 'build-identity.json', JSON.stringify(identity));
  return {
    status: 'passed', summary: `Imported ${fileName} (${pkg}${versionName ? ' v' + versionName : ''}); it points at ${staging ? 'the staging server' : 'the local test stack'}`,
    evidence: [scanLog, identityEvidence],
    details: {...identity, certificatePinFound: scan.pinFound},
  };
}

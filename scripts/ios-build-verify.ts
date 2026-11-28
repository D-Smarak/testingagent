#!/usr/bin/env node
/**
 * M7 producer-neutral iOS build artifact verifier (survives the Codemagic retirement).
 *
 *   npx tsx scripts/ios-build-verify.ts .state/ios-builds/<buildId>
 *
 * Checks the v1 manifest schema, confinement under `.state/ios-builds/`, symlink refusal, basename-only file names,
 * byte counts and SHA-256 of every listed file, and the exact iOS bundle-id allowlist (empty = fail closed).
 * Exit 0 only when integrity and bundle checks both pass.
 */
import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {root} from '../packages/worker/src/config.ts';
import {localIOSBundleIds} from '../packages/worker/src/ios/policy.ts';
import {IOS_ALLOWED_BUNDLE_IDS, iosBuildArtifactSchema} from '../packages/contracts/src/ios-build.ts';

export type IosVerifyResult = {ok: boolean; integrityOk: boolean; bundleAllowed: boolean; dir: string; buildId?: string; producer?: string; bundleId?: string | null; issues: string[]; files: {name: string; ok: boolean}[]};

function sha256(file: string) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 ** 2);
    let size: number;
    while ((size = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, size));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

export function verifyIosBuildDir(dir: string, opts: {base: string; allowedBundleIds?: readonly string[]}): IosVerifyResult {
  const issues: string[] = [];
  const out: IosVerifyResult = {ok: false, integrityOk: false, bundleAllowed: false, dir, issues, files: []};
  const base = fs.realpathSync(opts.base);
  const buildsRoot = path.join(base, '.state', 'ios-builds');
  const abs = path.resolve(dir);
  let real: string;
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) return (issues.push('build-dir-is-symlink'), out);
    real = fs.realpathSync(abs);
  } catch {
    return (issues.push('build-dir-missing'), out);
  }
  if (!real.startsWith(buildsRoot + path.sep)) return (issues.push('build-dir-outside-.state/ios-builds'), out);
  const manifestPath = path.join(real, 'build-artifact.json');
  let manifest: unknown;
  try {
    const manifestStat = fs.lstatSync(manifestPath);
    if (manifestStat.isSymbolicLink()) return (issues.push('manifest-is-symlink'), out);
    if (!manifestStat.isFile() || manifestStat.size > 64 * 1024) return (issues.push('manifest-invalid-file'), out);
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return (issues.push('manifest-missing-or-invalid-json'), out);
  }
  const parsed = iosBuildArtifactSchema.safeParse(manifest);
  if (!parsed.success) {
    issues.push(...parsed.error.issues.slice(0, 5).map(i => `schema:${i.path.join('.')}:${i.message}`.slice(0, 160)));
    return out;
  }
  const m = parsed.data;
  Object.assign(out, {buildId: m.buildId, producer: m.producer, bundleId: m.bundleId});
  if (path.basename(real) !== m.buildId) issues.push('build-dir-name-mismatch');
  if (new Set(m.files.map(item => item.name)).size !== m.files.length) issues.push('duplicate-artifacts');
  let integrity = issues.length === 0;
  for (const f of m.files) {
    const p = path.join(real, f.name);
    let ok = false;
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) issues.push(`symlink:${f.name}`);
      else if (!st.isFile()) issues.push(`not-regular-file:${f.name}`);
      else if (st.size !== f.bytes) issues.push(`size-mismatch:${f.name}`);
      else if (sha256(p) !== f.sha256) issues.push(`sha256-mismatch:${f.name}`);
      else ok = true;
    } catch {
      issues.push(`missing:${f.name}`);
    }
    out.files.push({name: f.name, ok});
    integrity &&= ok;
  }
  const allow = opts.allowedBundleIds ?? IOS_ALLOWED_BUNDLE_IDS;
  out.bundleAllowed = !!m.bundleId && allow.includes(m.bundleId);
  if (!out.bundleAllowed) issues.push(m.bundleId ? `bundle-not-allowlisted:${m.bundleId}` : 'bundle-id-missing');
  out.integrityOk = integrity;
  out.ok = integrity && out.bundleAllowed;
  return out;
}

export type IosBuildTarget = 'simulator' | 'physical-unsigned' | 'physical-signed';

export function verifyPackagedIosApp(artifact: string, bundleId: string, target: IosBuildTarget) {
  if (process.platform !== 'darwin') throw Error('Inspecting the packaged iOS app requires macOS');
  const inspect = {timeout: 30_000, maxBuffer: 8 * 1024 ** 2, stdio: ['ignore', 'pipe', 'ignore'] as const};
  const entries = execFileSync('/usr/bin/unzip', ['-Z1', artifact], {...inspect, stdio: [...inspect.stdio]}).toString().trimEnd().split('\n');
  const candidates = entries.filter(entry => /^[A-Za-z0-9_. -]+\.app\/Info\.plist$/.test(entry));
  if (candidates.length !== 1) throw Error('iOS archive must contain one app Info.plist');
  const app = candidates[0].split('/', 1)[0];
  if (entries.some(entry => !entry.startsWith(app + '/') || entry.split('/').includes('..'))) throw Error('Invalid iOS app archive layout');
  const plist = execFileSync('/usr/bin/unzip', ['-p', artifact, candidates[0]], {...inspect, stdio: [...inspect.stdio]});
  const property = (key: string) => execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', '-'], {
    input: plist, encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'],
  }).trim();
  if (property('CFBundleIdentifier') !== bundleId) throw Error('Packaged iOS bundle identifier does not match the manifest');
  if (property('CFBundleSupportedPlatforms.0') !== (target === 'simulator' ? 'iPhoneSimulator' : 'iPhoneOS')) {
    throw Error('Packaged iOS build platform does not match the manifest');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('Usage: npx tsx scripts/ios-build-verify.ts .state/ios-builds/<buildId>');
    process.exit(4);
  }
  const r = verifyIosBuildDir(dir, {base: root, allowedBundleIds: localIOSBundleIds});
  console.log(JSON.stringify(r, null, 2));
  process.exitCode = r.ok ? 0 : 1;
}

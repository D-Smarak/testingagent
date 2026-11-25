#!/usr/bin/env tsx
/**
 * M7 producer-neutral iOS build artifact verifier (survives the Codemagic retirement).
 *
 *   npx tsx scripts/ios-build-verify.ts .state/ios-builds/<buildId>
 *
 * Checks the v1 manifest schema, confinement under `.state/ios-builds/`, symlink refusal, basename-only file names,
 * byte counts and SHA-256 of every listed file, and the exact iOS bundle-id allowlist (empty = fail closed).
 * Exit 0 only when integrity and bundle checks both pass.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {IOS_ALLOWED_BUNDLE_IDS, iosBuildArtifactSchema} from '../packages/contracts/src/ios-build.ts';

export type IosVerifyResult = {ok: boolean; integrityOk: boolean; bundleAllowed: boolean; dir: string; buildId?: string; producer?: string; bundleId?: string | null; issues: string[]; files: {name: string; ok: boolean}[]};

export function verifyIosBuildDir(dir: string, opts: {base: string; allowedBundleIds?: readonly string[]}): IosVerifyResult {
  const issues: string[] = [];
  const out: IosVerifyResult = {ok: false, integrityOk: false, bundleAllowed: false, dir, issues, files: []};
  const buildsRoot = path.join(fs.realpathSync(opts.base), '.state', 'ios-builds');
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
    if (fs.lstatSync(manifestPath).isSymbolicLink()) return (issues.push('manifest-is-symlink'), out);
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
  let integrity = issues.length === 0;
  for (const f of m.files) {
    const p = path.join(real, f.name);
    let ok = false;
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) issues.push(`symlink:${f.name}`);
      else if (st.size !== f.bytes) issues.push(`size-mismatch:${f.name}`);
      else if (crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') !== f.sha256) issues.push(`sha256-mismatch:${f.name}`);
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('Usage: npx tsx scripts/ios-build-verify.ts .state/ios-builds/<buildId>');
    process.exit(4);
  }
  const base = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const r = verifyIosBuildDir(dir, {base});
  console.log(JSON.stringify(r, null, 2));
  process.exitCode = r.ok ? 0 : 1;
}

import fs from 'node:fs';
import path from 'node:path';
import {ANDROID_PACKAGE_ALLOWLIST, isAllowlistedPackage, type Assertion} from '../../../../contracts/src/index.ts';
import {evidenceDir, logEvidence, root, run, sdk, under} from '../../runtime.ts';
import {flutterTarget} from '../flutter/matrix.ts';
import {locateBuildApk} from '../flutter/build-artifact.ts';
import type {EngineContext} from '../types.ts';

/**
 * Deterministic mobile security audit of a locally built APK (policy class `observe`, no device). The APK is
 * located by build job + exact SHA-256 and must carry an allowlisted package. Manifest checks use aapt2, signing
 * uses apksigner, content uses scripts/phase-a/apk-scan.py (values never leave the scanner; only rule, entry,
 * count and a hash prefix do). Every check emits passed or failed, so a fix resolves its incident.
 */
export type XmlNode = {name: string; attrs: Record<string, string>; children: XmlNode[]};

/** Parse `aapt2 dump xmltree` output into elements with namespace-free attribute names. */
export function parseXmlTree(out: string): XmlNode | undefined {
  const rootNode: XmlNode = {name: '#root', attrs: {}, children: []};
  const stack: {depth: number; node: XmlNode}[] = [{depth: -1, node: rootNode}];
  for (const line of out.split('\n')) {
    const m = line.match(/^(\s*)(E|A): (.*)$/);
    if (!m) continue;
    const depth = m[1].length;
    if (m[2] === 'E') {
      const node: XmlNode = {name: m[3].replace(/\s*\(line=\d+\)\s*$/, '').trim(), attrs: {}, children: []};
      while (stack.length > 1 && stack.at(-1)!.depth >= depth) stack.pop();
      stack.at(-1)!.node.children.push(node);
      stack.push({depth, node});
    } else {
      const a = m[3].match(/^(?:[^=]*?:)?([A-Za-z_][\w.-]*)(?:\(0x[0-9a-f]+\))?=(.*)$/);
      if (!a) continue;
      let value = a[2].replace(/\s*\(Raw: .*\)$/, '').trim();
      if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
      while (stack.length > 1 && stack.at(-1)!.depth >= depth) stack.pop();
      stack.at(-1)!.node.attrs[a[1]] = value;
    }
  }
  return rootNode.children[0];
}
const find = (n: XmlNode | undefined, name: string): XmlNode[] => (n ? [...(n.name === name ? [n] : []), ...n.children.flatMap(c => find(c, name))] : []);
const truthy = (v: string | undefined) => v === 'true' || v === '0xffffffff' || v === '-1';

export type Component = {kind: string; name: string; exported: boolean; permission?: string; launcher: boolean; browsableOnly: boolean};
export function components(manifest: XmlNode): Component[] {
  const app = find(manifest, 'application')[0];
  return (app?.children ?? []).filter(c => ['activity', 'activity-alias', 'service', 'receiver', 'provider'].includes(c.name)).map(c => {
    const filters = c.children.filter(x => x.name === 'intent-filter');
    const actions = filters.flatMap(f => find(f, 'action').map(a => a.attrs.name));
    const categories = filters.flatMap(f => find(f, 'category').map(a => a.attrs.name));
    return {
      kind: c.name, name: c.attrs.name ?? '?', exported: truthy(c.attrs.exported) || (c.attrs.exported === undefined && filters.length > 0),
      permission: c.attrs.permission ?? c.attrs.readPermission, launcher: actions.includes('android.intent.action.MAIN') && categories.includes('android.intent.category.LAUNCHER'),
      browsableOnly: filters.length > 0 && actions.every(a => a === 'android.intent.action.VIEW' || a === 'android.intent.action.MAIN') && categories.includes('android.intent.category.BROWSABLE'),
    };
  });
}

/** Attributes and components that TestingAgent's reviewed manifest overlay sets or removes: not the app's choice. */
export function overlayControlled(overlayXml: string) {
  const attrs = [...overlayXml.matchAll(/tools:replace="([^"]+)"/g)].flatMap(m => m[1].split(',').map(s => s.trim().replace(/^android:/, '')));
  const removed = [...overlayXml.matchAll(/<(?:provider|activity|service|receiver)\s+android:name="([^"]+)"\s+tools:node="remove"/g)].map(m => m[1]);
  return {attrs: new Set(attrs), removed: new Set(removed)};
}

export async function apkAudit(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const dir = evidenceDir(job.id);
  const target = flutterTarget(job);
  const found = await locateBuildApk(job.input?.buildJobId, job.input?.buildSha256);
  if (!found) return {status: 'blocked' as const, summary: 'APK audit requires a local flutter-build job id and the exact APK SHA-256', evidence: []};
  const {apk, identity} = found;
  const buildTools = fs.readdirSync(path.join(sdk, 'build-tools')).filter(v => /^\d/.test(v)).sort((a, b) => b.localeCompare(a, undefined, {numeric: true}))[0];
  const tool = (name: string) => path.join(sdk, 'build-tools', buildTools, name);
  const dump = await run(tool('aapt2'), ['dump', 'xmltree', '--file', 'AndroidManifest.xml', apk], {timeout: 60_000, signal});
  const manifest = dump.code === 0 ? parseXmlTree(dump.stdout) : undefined;
  if (!manifest) throw Error('Could not read the APK manifest');
  const pkg = manifest.attrs.package;
  const flavors = Object.entries(target.flavors).map(([name, f]) => ({name, packageName: f!.packageName}));
  const flavor = flavors.find(f => f.packageName === pkg)?.name ?? identity?.flavor;
  const assertions: Assertion[] = [];
  const report: Record<string, unknown> = {apkSha256: job.input.buildSha256, package: pkg, flavor, buildTools};
  const probe = (location: string, defectClass: string) => ({surface: 'android' as const, location, deviceProfile: 'any', defectClass});
  const check = (location: string, defectClass: string, failure?: {severity: 'P0' | 'P1' | 'P2' | 'P3'; signature: string; title: string}) =>
    assertions.push(failure ? {probe: probe(location, defectClass), status: 'failed', ...failure, evidenceRefs: ['apk-audit.json']} : {probe: probe(location, defectClass), status: 'passed'});
  const devBuild = flavor === 'dev';

  // 1. Package identity: the exact allowlist, and the manifest flavor's package (the production package is P0).
  const pkgOk = typeof pkg === 'string' && isAllowlistedPackage(pkg) && flavors.some(f => f.packageName === pkg) && identity?.packageName === pkg;
  check('apk:manifest', 'package-allowlist', pkgOk ? undefined : {severity: 'P0', signature: 'package ' + String(pkg), title: `APK package ${pkg} is not the allowlisted flavor package (${ANDROID_PACKAGE_ALLOWLIST.join(', ')})`});
  if (!pkgOk) {
    return {status: 'failed' as const, summary: 'APK package is not an allowlisted flavor package; audit stopped', evidence: [await logEvidence(dir, 'apk-audit.json', JSON.stringify(report, null, 2))], assertions};
  }
  const overlayFile = target.buildOverlay?.files.find(f => /AndroidManifest\.xml$/.test(f.to));
  const overlay = overlayFile ? overlayControlled(fs.readFileSync(under(path.join(root, 'targets'), path.resolve(root, overlayFile.from)), 'utf8')) : {attrs: new Set<string>(), removed: new Set<string>()};
  report.overlayControlled = {attributes: [...overlay.attrs], removedComponents: [...overlay.removed]};
  const app = find(manifest, 'application')[0] ?? {name: 'application', attrs: {}, children: []};

  // 2. Application flags. Debuggable and the debug certificate are expected for a dev debug build.
  const debuggable = truthy(app.attrs.debuggable);
  check('apk:application', 'debuggable', debuggable && !devBuild ? {severity: 'P1', signature: 'android:debuggable=true', title: `${flavor} build is debuggable`} : undefined);
  report.debuggable = {value: debuggable, expectedForDevBuild: devBuild};
  if (overlay.attrs.has('usesCleartextTraffic')) report.cleartext = 'not assessed: set by the TestingAgent build overlay';
  else check('apk:application', 'cleartext-traffic', truthy(app.attrs.usesCleartextTraffic) ? {severity: devBuild ? 'P2' : 'P1', signature: 'usesCleartextTraffic=true', title: 'App allows cleartext HTTP traffic (usesCleartextTraffic=true)'} : undefined);
  const backup = app.attrs.allowBackup === undefined ? 'default (true)' : app.attrs.allowBackup;
  check('apk:application', 'allow-backup', backup === 'false' ? undefined : {severity: 'P3', signature: 'allowBackup ' + backup, title: `Application data backup is allowed (allowBackup ${backup}); tokens in app storage can leave the device`});

  // 3. Network security config (cleartext domains, trusted user CAs).
  const nscRef = app.attrs.networkSecurityConfig;
  const scanSpecFile = path.join(dir, 'apk-scan-spec.json');
  const hosts: string[] = (job.environment?.config?.forbiddenExternalHosts ?? []).filter((h: unknown) => typeof h === 'string');
  fs.writeFileSync(scanSpecFile, JSON.stringify({hosts, exclude: job.project.scanning?.apkExcludePaths ?? []}));
  ctx.guard?.assertValid();
  const scanRun = await run('python3', ['-I', path.join(root, 'scripts/phase-a/apk-scan.py'), apk, scanSpecFile], {timeout: 900_000, signal});
  const scan = JSON.parse(scanRun.stdout.trim().split('\n').at(-1) || '{}');
  if (scanRun.code !== 0 || scan.error) throw Error('APK content scan failed' + (scan.error ? ': ' + scan.error : ''));
  let nsc: {cleartext: boolean; userCas: boolean; file?: string} = {cleartext: false, userCas: false};
  if (nscRef) {
    for (const file of (scan.xml as string[]).filter(f => /network_security/i.test(f))) {
      const x = await run(tool('aapt2'), ['dump', 'xmltree', '--file', file, apk], {timeout: 60_000, signal});
      const tree = x.code === 0 ? parseXmlTree(x.stdout) : undefined;
      nsc = {file, cleartext: find(tree, 'base-config').concat(find(tree, 'domain-config')).some(n => truthy(n.attrs.cleartextTrafficPermitted)),
        userCas: find(tree, 'certificates').some(n => n.attrs.src === 'user')};
    }
  }
  report.networkSecurityConfig = {referenced: !!nscRef, ...nsc};
  check('apk:network-security-config', 'cleartext-domains', nsc.cleartext ? {severity: devBuild ? 'P3' : 'P2', signature: 'cleartextTrafficPermitted', title: 'Network security config permits cleartext traffic'} : undefined);
  check('apk:network-security-config', 'user-ca-trust', nsc.userCas && !devBuild ? {severity: 'P2', signature: 'certificates src=user', title: 'App trusts user-installed CA certificates'} : undefined);

  // 4. Exported components without a permission (launcher and browsable deep links are expected entry points).
  const comps = components(manifest).filter(c => !overlay.removed.has(c.name));
  report.exported = comps.filter(c => c.exported).map(c => ({kind: c.kind, name: c.name, permission: c.permission ?? null, launcher: c.launcher, deepLink: c.browsableOnly}));
  for (const c of comps.filter(c => c.exported && !c.launcher && !c.browsableOnly)) {
    const open = !c.permission;
    check(`apk:${c.kind}:${c.name}`.slice(0, 300), 'exported-component', open ? {severity: c.kind === 'activity' || c.kind === 'activity-alias' ? 'P3' : 'P2', signature: `${c.kind} exported without permission`, title: `Exported ${c.kind} ${c.name} has no permission`} : undefined);
  }

  // 5. SDK levels and signing.
  const usesSdk = find(manifest, 'uses-sdk')[0]?.attrs ?? {};
  const targetSdk = Number(usesSdk.targetSdkVersion), minSdk = Number(usesSdk.minSdkVersion);
  report.sdk = {minSdk, targetSdk};
  check('apk:manifest', 'target-sdk', Number.isFinite(targetSdk) && targetSdk < 34 ? {severity: 'P3', signature: 'targetSdk ' + targetSdk, title: `targetSdkVersion ${targetSdk} is below 34`} : undefined);
  const signer = await run(tool('apksigner'), ['verify', '--print-certs', '--verbose', apk], {timeout: 120_000, signal});
  const schemes = Object.fromEntries([...signer.stdout.matchAll(/Verified using (v[\d.]+) scheme[^:]*: (true|false)/g)].map(m => [m[1], m[2] === 'true']));
  const dn = signer.stdout.match(/Signer #1 certificate DN: (.+)/)?.[1]?.trim();
  const debugCert = /CN=Android Debug/.test(dn ?? '');
  report.signing = {verifies: signer.code === 0 && /^Verifies/m.test(signer.stdout), schemes, debugCertificate: debugCert};
  check('apk:signing', 'signature-invalid', signer.code === 0 ? undefined : {severity: 'P1', signature: 'apksigner verify failed', title: 'APK signature does not verify'});
  check('apk:signing', 'debug-certificate', debugCert && !devBuild ? {severity: 'P2', signature: 'debug certificate', title: `${flavor} build is signed with the Android debug certificate`} : undefined);
  check('apk:signing', 'v1-only-signature', signer.code === 0 && schemes.v1 && !schemes.v2 && !schemes.v3 ? {severity: 'P3', signature: 'v1 only', title: 'APK uses only the legacy v1 (JAR) signature scheme'} : undefined);

  // 6. Bundled content: dotenv key names, secret patterns (no values), production host references.
  const expectedEnv = (target.dotenv?.mode ?? 'synthetic').startsWith('synthetic') ? ['BUNDLE_ID'] : [];
  const extraKeys = (scan.dotenv as {entry: string; keys: string[]}[]).flatMap(d => d.keys.filter(k => !expectedEnv.includes(k)).map(k => `${d.entry}:${k}`));
  const unexpectedFiles = (scan.dotenv as {entry: string}[]).filter(d => d.entry !== 'assets/flutter_assets/.env').map(d => d.entry);
  report.dotenv = {files: (scan.dotenv as any[]).map(d => ({entry: d.entry, size: d.size, keys: d.keys})), unexpectedKeys: extraKeys};
  check('apk:bundle', 'bundled-env-keys', extraKeys.length || unexpectedFiles.length ? {severity: 'P1', signature: 'env keys ' + [...extraKeys, ...unexpectedFiles].sort().join(','), title: `Bundled dotenv carries unexpected keys: ${[...extraKeys, ...unexpectedFiles].slice(0, 8).join(', ')}`} : undefined);
  const RULES = ['private-key', 'service-account-key', 'aws-access-key', 'stripe-live-secret', 'github-token', 'slack-token', 'openrouter-key', 'stripe-test-secret', 'jwt', 'secret-assignment', 'google-api-key', 'google-auth-key'];
  report.secrets = scan.secrets;
  for (const rule of RULES) {
    const hits = (scan.secrets as any[]).filter(s => s.rule === rule);
    if (!hits.length) check('apk:bundle', 'bundled-' + rule, undefined);
    for (const h of hits.slice(0, 20))
      check('apk:bundle', 'bundled-' + rule, {severity: h.severity, signature: `${rule} ${h.entry} ${h.valueSha256Prefix}`, title: `${rule} pattern in ${h.entry} (${h.count}×, value redacted, sha256 ${h.valueSha256Prefix}…)`});
  }
  for (const host of hosts) {
    const refs = (scan.hosts as any[]).filter(h => h.host === host.toLowerCase());
    const count = refs.reduce((n, h) => n + h.count, 0);
    check('apk:bundle', 'production-host-reference', count ? {severity: 'P3', signature: `${host} in ${refs.map(r => r.entry).sort().join(',')}`, title: `${count} reference(s) to forbidden host ${host} in ${refs.map(r => r.entry).slice(0, 3).join(', ')} (static strings; review whether a local build can call it)`} : undefined);
  }
  report.scan = {entries: scan.entries, scanned: scan.scanned, bytesScanned: scan.bytesScanned, skipped: scan.skipped};
  const failed = assertions.filter(a => a.status === 'failed');
  return {
    status: failed.length ? 'failed' as const : 'passed' as const,
    summary: `APK audit of ${pkg} (${flavor}): ${assertions.length} checks, ${failed.length} finding(s) (${['P0', 'P1', 'P2', 'P3'].map(s => `${failed.filter(a => a.severity === s).length} ${s}`).join(', ')})`,
    evidence: [await logEvidence(dir, 'apk-audit.json', JSON.stringify(report, null, 2))],
    details: {package: pkg, flavor, checks: assertions.length, findings: failed.length, sourceCommit: identity?.sourceCommit},
    assertions,
  };
}

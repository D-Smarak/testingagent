/**
 * Standalone local build of an allowlisted Flutter flavor through the real `flutterBuild` engine, without the
 * coordinator or the worker daemon (so it cannot collide with other Phase A work).
 *
 * The APK lands in `.state/spool/<jobId>/<attempt>/` exactly like a leased build, so `mobile-explore-live.ts
 * --install --build-job <jobId> --build-sha <sha256>` can verify and install it.
 *
 * Usage:
 *   TESTINGAGENT_ROOT=/path/to/testingagent npx tsx scripts/phase-a/flutter-build-live.ts [--flavor dev|phase1] [--label name]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {parseProject} from '../../packages/contracts/src/index.ts';
import {flutterBuild} from '../../packages/worker/src/engines/flutter/build.ts';
import {loopbackCertificate} from '../../packages/worker/src/engines/flutter/mobile.ts';
import {setAttempt, state} from '../../packages/worker/src/runtime.ts';

const argv = process.argv.slice(2);
const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const flavor = flag('--flavor') ?? 'phase1';
const label = (flag('--label') ?? `build-${flavor}`).replace(/[^a-z0-9_-]/gi, '-');

const manifestPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../targets/nepolive/project.json');
const parsed = parseProject(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
if (parsed.version !== 2) throw Error('Expected v2 manifest');
const project = parsed.value;
const envCfg = project.environments.find(e => e.name === 'local');
const target = project.targets.find(t => t.kind === 'flutter');
if (!envCfg || !target || target.kind !== 'flutter') throw Error('Missing local Flutter target in manifest');
if (!(target.flavors as Record<string, unknown>)[flavor]) throw Error(`Manifest has no flavor ${flavor}`);

const origin = new URL(envCfg.origin);
const pinnedSha256 = await loopbackCertificate(origin);
const jobId = crypto.randomUUID();
setAttempt(jobId, crypto.randomUUID());
const job = {
  id: jobId,
  engine: 'flutter-build',
  target_id: target.id,
  project,
  environment: {name: envCfg.name, kind: envCfg.kind, config: envCfg, safety: envCfg.safety},
  input: {flavor, pinnedSha256},
};
console.log(JSON.stringify({jobId, flavor, origin: origin.origin}, null, 2));
const started = Date.now();
const result: any = await flutterBuild(job);
const outDir = path.join(state, 'reports/phase-a/mobile-explore', label);
fs.mkdirSync(outDir, {recursive: true});
const report = {
  time: new Date().toISOString(),
  jobId,
  flavor,
  status: result.status,
  summary: result.summary,
  details: result.details ?? null,
  minutes: Number(((Date.now() - started) / 60000).toFixed(1)),
};
fs.writeFileSync(path.join(outDir, 'build.json'), JSON.stringify(report, null, 2));
for (const item of result.evidence ?? []) {
  if (item?.path && /flutter-build\.log$/.test(item.path) && fs.existsSync(item.path)) {
    // Keep only the tail of the build log in the report folder; the full log stays in the spool.
    fs.writeFileSync(path.join(outDir, 'flutter-build.tail.log'), fs.readFileSync(item.path, 'utf8').split('\n').slice(-60).join('\n'));
  }
}
console.log('\n=== BUILD ===');
console.log(JSON.stringify(report, null, 2));

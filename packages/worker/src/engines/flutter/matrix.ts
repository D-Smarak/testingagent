import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {DEVICE_PROFILES, STAGING_FLUTTER_ENGINES, assertAllowlistedPackage, type Assertion, type TargetConfig} from '../../../../contracts/src/index.ts';
import {workerConfig} from '../../config.ts';
import {evidence, evidenceDir, logEvidence, root, run, under} from '../../runtime.ts';
import {resolveRepo} from '../api/repos.ts';
import type {EngineContext} from '../types.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';

type FlutterTarget = Extract<TargetConfig, {kind: 'flutter'}>;

/**
 * The job's Flutter target. Flutter jobs run on a loopback (local/qa) environment, or (W11, D-36) on a `staging`
 * environment for build registration (`apk-import`) and the D-36 device engines only; each of those engines then applies
 * the staging lane's own rules (`staging-lane.ts`). Every other engine and every other kind stays refused.
 */
export function flutterTarget(job: any): FlutterTarget {
  const stagingLane = job.environment?.kind === 'staging' && STAGING_FLUTTER_ENGINES.includes(job.engine);
  if (!isLoopbackKind(job.environment?.kind) && !stagingLane) throw Error('Flutter jobs require a local environment');
  const target = (job.project.targets as TargetConfig[] | undefined)?.find((item): item is FlutterTarget =>
    item.kind === 'flutter' && item.environment === job.environment.name && (!job.target_id || item.id === job.target_id));
  if (!target) throw Error('No Flutter target for this job environment');
  return target;
}

export function flutterExecutable(target: FlutterTarget) {
  const version = target.sdkVersion;
  const sdk = version && workerConfig.flutterSdks[version];
  if (!sdk) throw Error('Configure the requested Flutter SDK with testingagent worker configure');
  const metadata = JSON.parse(fs.readFileSync(path.join(sdk, 'bin/cache/flutter.version.json'), 'utf8'));
  if (metadata.frameworkVersion !== version) throw Error('Configured Flutter SDK version does not match the target');
  return path.join(sdk, 'bin/flutter');
}

export const flutterEnv = {CI: 'true', FLUTTER_SUPPRESS_ANALYTICS: 'true'};

/** The package the synthetic dotenv names: the requested flavor's, else the first declared flavor's. */
export function stagingPackage(target: FlutterTarget) {
  return (target.flavors.dev ?? target.flavors.stg ?? Object.values(target.flavors).find(Boolean))!.packageName;
}

export async function stageFlutter(job: any, target: FlutterTarget, checkout: string, signal?: AbortSignal, pkg = stagingPackage(target)) {
  const repo = resolveRepo(job, target.repo);
  const staged = await run('python3', [path.join(root, 'scripts/phase-a/stage-flutter.py'), repo, checkout, assertAllowlistedPackage(pkg)], {timeout: 60_000, signal});
  const commit = staged.stdout.trim();
  if (staged.code !== 0 || !/^[a-f0-9]{40,64}$/.test(commit)) throw Error('Could not export committed Flutter source');
  return commit;
}

/** Flutter's machine reporter marks each matrix case explicitly. A missing case cannot pass. */
export function matrixOutcomes(output: string, expected: ReadonlySet<string>) {
  const tests = new Map<number, string>();
  const results = new Map<string, string>();
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'testStart' && expected.has(event.test?.name)) tests.set(event.test.id, event.test.name);
    const name = tests.get(event.testID);
    if (event.type === 'testDone' && name && !event.hidden) {
      results.set(name, event.skipped ? 'skipped' : event.result === 'success' ? 'passed' : 'failed');
    }
  }
  return [...expected].map(name => ({name, status: results.get(name) ?? 'blocked'}));
}

/** Probe-aligned screenshot name, identical to the web engine's: `shot-<deviceProfile>-<slug(location)>.png`, sanitized. */
export const matrixShotName = (screen: string, profile: string, scale: string, variant: string) =>
  `shot-${profile}@${scale}x-${variant}-${screen.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'root'}.png`.replace(/[^a-zA-Z0-9._-]/g, '_');

const screenId = z.string().regex(/^[a-z0-9-]{1,70}$/);
const matrixRegistry = z.array(z.union([screenId, z.strictObject({id: screenId, keyboard: z.literal(false)})])).min(1);

export function matrixScreens(registry: unknown, keyboard: boolean, selection: unknown) {
  const registered = matrixRegistry.parse(registry);
  const ids = registered.map(entry => typeof entry === 'string' ? entry : entry.id);
  if (new Set(ids).size !== ids.length) throw Error('Duplicate Flutter screen in registry');
  const selected = selection === undefined ? ids : z.array(screenId).min(1).parse(selection);
  if (selected.some(id => !ids.includes(id))) throw Error('Unknown Flutter screen');
  return Object.fromEntries(registered.flatMap(entry => {
    const id = typeof entry === 'string' ? entry : entry.id;
    return selected.includes(id) ? [[id, keyboard && typeof entry === 'string' ? ['closed', 'open'] : ['closed']]] : [];
  }));
}

export function matrixMeasurements(output: string, expected: ReadonlySet<string>) {
  return output.split('\n').flatMap(line => {
    if (!line.startsWith('{')) return [];
    try {
      const event = JSON.parse(line);
      if (event.type !== 'print' || !event.message?.startsWith('TA_GEOMETRY ')) return [];
      const data = JSON.parse(event.message.slice('TA_GEOMETRY '.length));
      const parsed = z.strictObject({
        test: z.string(), label: z.string().regex(/^[a-z0-9-]{1,70}$/),
        targetWidth: z.number().nonnegative(), targetHeight: z.number().nonnegative(),
        semanticsWidth: z.number().nonnegative(), semanticsHeight: z.number().nonnegative(), minimum: z.number().positive(),
      }).safeParse(data);
      return parsed.success && expected.has(parsed.data.test) ? [parsed.data] : [];
    } catch {
      return [];
    }
  }).slice(0, 2000);
}

/** Copy the harness's PNGs (only names that match an expected case, only real PNGs, bounded size) into evidence. */
async function collectShots(from: string, dir: string, expected: ReadonlySet<string>) {
  const out = [];
  for (const file of fs.existsSync(from) ? fs.readdirSync(from).sort() : []) {
    const m = file.match(/^TA__([a-z0-9-]{1,70})__([a-z0-9-]{1,60})__([0-9.]{1,5})__(open|closed)\.png$/);
    if (!m || !expected.has(`TA|${m[1]}|${m[2]}|${m[3]}|${m[4]}`)) continue;
    const source = path.join(from, file);
    const stat = fs.lstatSync(source);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) continue;
    const head = Buffer.alloc(8);
    const fd = fs.openSync(source, 'r');
    fs.readSync(fd, head, 0, 8, 0);
    fs.closeSync(fd);
    if (head.readUInt32BE(0) !== 0x89504e47) continue;
    const target = path.join(dir, matrixShotName(m[1], m[2], m[3], m[4]));
    fs.copyFileSync(source, target);
    out.push(await evidence(target, 'image/png'));
  }
  return out;
}

export async function flutterTest(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const dir = evidenceDir(job.id);
  const target = flutterTarget(job);
  const matrix = target.matrix;
  if (!matrix?.harness || !target.screenRegistry) throw Error('Flutter matrix harness and screen registry are required');
  const registry: unknown = JSON.parse(fs.readFileSync(under(path.join(root, 'targets'), path.resolve(root, target.screenRegistry)), 'utf8'));
  const screenVariants = matrixScreens(registry, matrix.keyboard, job.input?.screens);
  const profiles = DEVICE_PROFILES.filter(profile => !matrix.profiles.length || matrix.profiles.includes(profile.id));
  if (!profiles.length || matrix.profiles.some(id => !profiles.some(profile => profile.id === id))) throw Error('Unknown Flutter device profile');
  const expected = new Set(profiles.flatMap(profile => matrix.textScales.flatMap(scale =>
    Object.entries(screenVariants).flatMap(([screen, variants]) => variants.map(keyboard => `TA|${screen}|${profile.id}|${scale}|${keyboard}`)))));
  if (!expected.size || expected.size > 500) throw Error('Flutter matrix must contain 1 to 500 cases');
  const flutter = flutterExecutable(target);
  const checkout = fs.mkdtempSync(path.join(dir, 'checkout-'));
  try {
    const commit = await stageFlutter(job, target, checkout, signal);
    const harness = under(path.join(root, 'targets'), path.resolve(root, matrix.harness));
    const name = 'testingagent_matrix_test.dart';
    fs.copyFileSync(harness, path.join(checkout, 'test', name), fs.constants.COPYFILE_EXCL);
    ctx.guard?.assertValid();
    const deps = await run(flutter, ['pub', 'get', '--offline', '--enforce-lockfile'], {cwd: checkout, timeout: 120_000, signal, env: flutterEnv});
    if (deps.code !== 0) return {status: 'blocked' as const, summary: 'Flutter dependencies are unavailable for the locked source', evidence: [await logEvidence(dir, 'flutter-pub.log', deps.stdout + deps.stderr)], details: {sourceCommit: commit}};
    const spec = JSON.stringify({profiles, textScales: [...new Set(matrix.textScales)], screens: Object.keys(screenVariants), screenVariants,
      variants: matrix.keyboard ? ['closed', 'open'] : ['closed']});
    const shotsDir = path.join(checkout, 'ta-shots');
    if (matrix.screenshots) fs.mkdirSync(shotsDir);
    const checks = await run(flutter, ['test', '--no-pub', '--machine', '--concurrency=1', '--dart-define=TA_MATRIX=' + spec, ...(matrix.screenshots ? ['--dart-define=TA_SHOTS=' + shotsDir] : []), 'test/' + name],
      {cwd: checkout, timeout: 360_000, signal, env: flutterEnv});
    const cases = matrixOutcomes(checks.stdout, expected);
    const measurements = matrixMeasurements(checks.stdout, expected);
    const shots = matrix.screenshots ? await collectShots(shotsDir, dir, expected) : [];
    const assertions: Assertion[] = cases.map(({name, status}) => {
      const [, screen, profile, scale, keyboard] = name.split('|');
      return {
        probe: {surface: 'flutter', location: screen, deviceProfile: `${profile}@${scale}x-${keyboard}`, defectClass: 'layout-ergonomics'},
        status: status === 'passed' || status === 'failed' || status === 'skipped' ? status : 'blocked',
        ...(status === 'failed' ? {title: `Layout or reachability failed on ${screen}`, severity: 'P2', evidenceRefs: ['flutter-matrix.log']} : {}),
      };
    });
    const failed = cases.filter(item => item.status === 'failed').length;
    const incomplete = cases.filter(item => !['passed', 'failed'].includes(item.status)).length;
    return {
      status: incomplete || (checks.code !== 0 && !failed) ? 'blocked' as const : failed ? 'failed' as const : 'passed' as const,
      summary: `Flutter matrix: ${cases.length - incomplete}/${cases.length} cases completed, ${failed} failed`,
      evidence: [await logEvidence(dir, 'flutter-matrix.log', checks.stdout + '\n' + checks.stderr), ...shots,
        ...(measurements.length ? [await logEvidence(dir, 'flutter-matrix-measurements.json', JSON.stringify(measurements, null, 2))] : [])],
      details: {sourceCommit: commit, sdkVersion: target.sdkVersion, completed: cases.length - incomplete, failed, incomplete, screenshots: shots.length, measurements: measurements.length},
      assertions,
      coverage: assertions.filter(a => a.status === 'passed' || a.status === 'failed')
        .map(({probe}) => ({surface: probe.surface, location: probe.location, deviceProfile: probe.deviceProfile})),
    };
  } finally {
    fs.rmSync(checkout, {recursive: true, force: true});
  }
}

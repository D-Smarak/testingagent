import fs from 'node:fs';
import path from 'node:path';
import {DEVICE_PROFILES, assertAllowlistedPackage, type Assertion, type TargetConfig} from '../../../../contracts/src/index.ts';
import {workerConfig} from '../../config.ts';
import {evidenceDir, logEvidence, root, run, under} from '../../runtime.ts';
import {resolveRepo} from '../api/repos.ts';
import type {EngineContext} from '../types.ts';

type FlutterTarget = Extract<TargetConfig, {kind: 'flutter'}>;

export function flutterTarget(job: any): FlutterTarget {
  if (job.environment?.kind !== 'local') throw Error('Flutter jobs require a local environment');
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
  return (target.flavors.dev ?? target.flavors.stg)!.packageName;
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

export async function flutterTest(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const dir = evidenceDir(job.id);
  const target = flutterTarget(job);
  const matrix = target.matrix;
  if (!matrix?.harness || !target.screenRegistry) throw Error('Flutter matrix harness and screen registry are required');
  const registry: unknown = JSON.parse(fs.readFileSync(under(path.join(root, 'targets'), path.resolve(root, target.screenRegistry)), 'utf8'));
  if (!Array.isArray(registry) || !registry.length || registry.some(screen => typeof screen !== 'string' || !/^[a-z0-9-]{1,70}$/.test(screen))) {
    throw Error('Invalid Flutter screen registry');
  }
  const profiles = DEVICE_PROFILES.filter(profile => !matrix.profiles.length || matrix.profiles.includes(profile.id));
  if (!profiles.length || matrix.profiles.some(id => !profiles.some(profile => profile.id === id))) throw Error('Unknown Flutter device profile');
  const variants = matrix.keyboard ? ['closed', 'open'] : ['closed'];
  const expected = new Set(profiles.flatMap(profile => matrix.textScales.flatMap(scale =>
    variants.flatMap(keyboard => registry.map(screen => `TA|${screen}|${profile.id}|${scale}|${keyboard}`)))));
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
    const spec = JSON.stringify({profiles, textScales: [...new Set(matrix.textScales)], screens: [...new Set(registry)], variants});
    const checks = await run(flutter, ['test', '--no-pub', '--machine', '--concurrency=1', '--dart-define=TA_MATRIX=' + spec, 'test/' + name],
      {cwd: checkout, timeout: 360_000, signal, env: flutterEnv});
    const cases = matrixOutcomes(checks.stdout, expected);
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
      evidence: [await logEvidence(dir, 'flutter-matrix.log', checks.stdout + '\n' + checks.stderr)],
      details: {sourceCommit: commit, sdkVersion: target.sdkVersion, completed: cases.length - incomplete, failed, incomplete},
      assertions,
    };
  } finally {
    fs.rmSync(checkout, {recursive: true, force: true});
  }
}

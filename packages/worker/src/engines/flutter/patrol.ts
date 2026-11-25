import fs from 'node:fs';
import path from 'node:path';
import {PERMISSION_GROUPS, assertAllowlistedPackage} from '../../../../contracts/src/index.ts';
import {checkAdbCommand, type DeviceBroker} from '../../android/broker.ts';
import {run} from '../../runtime.ts';

/**
 * App-agnostic Patrol native-permission & system-surface runner adapter (M3).
 *
 * Enforces exact `<grantedPkg>.test` package allowlisting (fail-closed for all other packages),
 * probes `patrol_cli` / target `pubspec.yaml` / device test-APK availability honestly without
 * faking execution, and works identically on physical Android devices and `ta-*` AVDs.
 */
export type PatrolPermissionCase = {
  id: string;
  group: string;
  desiredState: 'allow' | 'deny';
  androidPermissions: string[];
  systemSurface: string;
  expectedOutcome: string;
};

export type TargetPatrolInspection = {
  pubspecFound: boolean;
  declaresPatrol: boolean;
  declaresPatrolFinders: boolean;
  declaresIntegrationTest: boolean;
  integrationTestFiles: string[];
};

export type PatrolProbeResult = {
  grantedPackage: string;
  testPackage: string;
  patrolCliAvailable: boolean;
  patrolCliVersion: string | null;
  targetDeclaresPatrol: boolean;
  targetDeclaresIntegrationTest: boolean;
  integrationTestFiles: string[];
  testApkInstalledOnDevice: boolean;
  ready: boolean;
  status: 'ready' | 'missing-dependency' | 'missing-test-apk' | 'missing-cli';
  boundary: string;
};

const SAFE_RUNNER = /^[A-Za-z0-9_.]{3,160}$/;
const SAFE_EXTRA_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_EXTRA_VAL = /^[A-Za-z0-9_./:-]{1,200}$/;

/**
 * Enforce exact `<grantedPkg>.test` instrumentation package allowlist (fail-closed).
 * Production packages, system packages, lookalikes, and mismatched `.test` packages are refused.
 */
export function assertPatrolTestPackage(grantedPkg: string, testPkg: string): string {
  const safeGranted = assertAllowlistedPackage(grantedPkg);
  const expected = `${safeGranted}.test`;
  if (testPkg !== expected) {
    throw Object.assign(
      Error(`Patrol instrumentation package refused: expected exact "${expected}", got "${String(testPkg)}"`),
      {policyBlocked: true, deviceCommandRefused: true},
    );
  }
  return expected;
}

/** Build a strictly allowlisted `am instrument -w ... <grantedPkg>.test/<runner>` adb command. */
export function buildPatrolInstrumentArgs(opts: {
  grantedPkg: string;
  testPkg?: string;
  runner?: string;
  targetTest?: string;
  extra?: Record<string, string>;
}): string[] {
  const safeGranted = assertAllowlistedPackage(opts.grantedPkg);
  const testPkg = assertPatrolTestPackage(safeGranted, opts.testPkg ?? `${safeGranted}.test`);
  const runner = opts.runner ?? 'pl.leancode.patrol.PatrolJUnitRunner';
  if (!SAFE_RUNNER.test(runner)) {
    throw Object.assign(Error(`Invalid Patrol runner class: ${runner}`), {deviceCommandRefused: true});
  }
  const extraPairs: string[] = [];
  const entries: [string, string][] = [
    ...(opts.targetTest ? [['class', opts.targetTest] as [string, string]] : []),
    ...Object.entries(opts.extra ?? {}),
  ];
  if (entries.length > 8) {
    throw Object.assign(Error('Too many instrumentation extras (max 8)'), {deviceCommandRefused: true});
  }
  for (const [k, v] of entries) {
    if (!SAFE_EXTRA_KEY.test(k) || !SAFE_EXTRA_VAL.test(v)) {
      throw Object.assign(Error(`Unsafe instrumentation extra "${k}"`), {deviceCommandRefused: true});
    }
    extraPairs.push('-e', k, v);
  }
  const args = ['shell', 'am', 'instrument', '-w', ...extraPairs, `${testPkg}/${runner}`];
  // Defense-in-depth: verify the final command against DeviceBroker's adb allowlist.
  checkAdbCommand(args, safeGranted);
  return args;
}

/** Build an app-agnostic Patrol native-permission & system-surface verification matrix. */
export function buildPatrolPermissionMatrix(permissions: Record<string, 'allow' | 'deny'> = {}): PatrolPermissionCase[] {
  const groups = Object.keys(permissions).length
    ? Object.entries(permissions)
    : ([
      ['notifications', 'allow'],
      ['notifications', 'deny'],
      ['location', 'allow'],
      ['location', 'deny'],
      ['camera', 'deny'],
      ['microphone', 'deny'],
    ] as [string, 'allow' | 'deny'][]);

  const surfaceFor = (group: string): string => {
    if (group === 'notifications') return 'Android runtime notification permission sheet';
    if (group === 'location') return 'Android foreground location permission dialog';
    if (group === 'camera' || group === 'microphone') return 'Android media hardware permission prompt';
    if (group === 'medialibrary') return 'Android scoped photo/media picker permission prompt';
    if (group === 'bluetooth') return 'Android nearby devices permission dialog';
    return `Android runtime permission surface (${group})`;
  };

  const cases: PatrolPermissionCase[] = [];
  for (const [group, desiredState] of groups) {
    const perms = PERMISSION_GROUPS[group];
    if (!perms?.length) continue;
    cases.push({
      id: `patrol-perm-${group}-${desiredState}`,
      group,
      desiredState,
      androidPermissions: perms.map(p => `android.permission.${p}`),
      systemSurface: surfaceFor(group),
      expectedOutcome: desiredState === 'allow'
        ? `Granting ${group} via native Android dialog unlocks the feature without crashes or permission loops`
        : `Denying ${group} via native Android dialog shows graceful fallback messaging without crashing or blocking navigation`,
    });
  }
  return cases;
}

/** Read-only inspection of a target Flutter repository's `pubspec.yaml` and `integration_test/` layout. */
export function inspectTargetPatrolSetup(repoDir: string): TargetPatrolInspection {
  const pubspecPath = path.join(repoDir, 'pubspec.yaml');
  if (!fs.existsSync(pubspecPath)) {
    return {
      pubspecFound: false,
      declaresPatrol: false,
      declaresPatrolFinders: false,
      declaresIntegrationTest: false,
      integrationTestFiles: [],
    };
  }
  const text = fs.readFileSync(pubspecPath, 'utf8');
  const declaresPatrol = /^\s+patrol\s*:/m.test(text);
  const declaresPatrolFinders = /^\s+patrol_finders\s*:/m.test(text);
  const declaresIntegrationTest = /^\s+integration_test\s*:/m.test(text);

  const integrationDir = path.join(repoDir, 'integration_test');
  const integrationTestFiles: string[] = [];
  if (fs.existsSync(integrationDir) && fs.statSync(integrationDir).isDirectory()) {
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('_test.dart')) {
          integrationTestFiles.push(path.relative(repoDir, full).replaceAll('\\', '/'));
        }
      }
    };
    walk(integrationDir);
  }
  integrationTestFiles.sort();
  return {
    pubspecFound: true,
    declaresPatrol,
    declaresPatrolFinders,
    declaresIntegrationTest,
    integrationTestFiles,
  };
}

/**
 * Honest fail-closed Patrol readiness probe: verifies `<grantedPkg>.test` allowlist, host `patrol` CLI,
 * target `pubspec.yaml` dependency, and device test APK presence. Never fabricates Patrol passes.
 */
export async function runPatrolProbe(opts: {
  broker: DeviceBroker;
  repoDir?: string;
  signal?: AbortSignal;
}): Promise<PatrolProbeResult> {
  if (!opts.broker.pkg) {
    throw Object.assign(Error('Patrol probe requires a granted Android package bound to DeviceBroker'), {policyBlocked: true});
  }
  const grantedPackage = assertAllowlistedPackage(opts.broker.pkg);
  const testPackage = assertPatrolTestPackage(grantedPackage, `${grantedPackage}.test`);

  const targetInfo = opts.repoDir
    ? inspectTargetPatrolSetup(opts.repoDir)
    : {pubspecFound: false, declaresPatrol: false, declaresPatrolFinders: false, declaresIntegrationTest: false, integrationTestFiles: []};

  let patrolCliAvailable = false;
  let patrolCliVersion: string | null = null;
  try {
    const cli = await run('patrol', ['--version'], {timeout: 5000, signal: opts.signal});
    if (cli.code === 0) {
      patrolCliAvailable = true;
      patrolCliVersion = (cli.stdout.trim() || cli.stderr.trim()).split('\n')[0]?.slice(0, 80) ?? 'unknown';
    }
  } catch {
    patrolCliAvailable = false;
  }

  let testApkInstalledOnDevice = false;
  try {
    const pm = await opts.broker.adb(['shell', 'pm', 'path', testPackage], {timeout: 5000});
    testApkInstalledOnDevice = pm.code === 0 && /^package:/m.test(pm.stdout);
  } catch {
    testApkInstalledOnDevice = false;
  }

  if (opts.repoDir && !targetInfo.declaresPatrol) {
    return {
      grantedPackage,
      testPackage,
      patrolCliAvailable,
      patrolCliVersion,
      targetDeclaresPatrol: false,
      targetDeclaresIntegrationTest: targetInfo.declaresIntegrationTest,
      integrationTestFiles: targetInfo.integrationTestFiles,
      testApkInstalledOnDevice,
      ready: false,
      status: 'missing-dependency',
      boundary: `Target pubspec.yaml does not declare the 'patrol' dependency (integration_test=${targetInfo.declaresIntegrationTest}); refusing to fake Patrol execution`,
    };
  }

  if (!testApkInstalledOnDevice) {
    return {
      grantedPackage,
      testPackage,
      patrolCliAvailable,
      patrolCliVersion,
      targetDeclaresPatrol: targetInfo.declaresPatrol,
      targetDeclaresIntegrationTest: targetInfo.declaresIntegrationTest,
      integrationTestFiles: targetInfo.integrationTestFiles,
      testApkInstalledOnDevice: false,
      ready: false,
      status: 'missing-test-apk',
      boundary: `Instrumentation test APK "${testPackage}" is not installed on device ${opts.broker.serial}; build and install the allowlisted test APK before running Patrol instrumentation`,
    };
  }

  if (!patrolCliAvailable) {
    return {
      grantedPackage,
      testPackage,
      patrolCliAvailable: false,
      patrolCliVersion: null,
      targetDeclaresPatrol: targetInfo.declaresPatrol,
      targetDeclaresIntegrationTest: targetInfo.declaresIntegrationTest,
      integrationTestFiles: targetInfo.integrationTestFiles,
      testApkInstalledOnDevice: true,
      ready: false,
      status: 'missing-cli',
      boundary: `Host 'patrol' CLI is not installed on PATH; test APK "${testPackage}" is installed and may be invoked via allowlisted am instrument only after Patrol CLI/runner verification`,
    };
  }

  return {
    grantedPackage,
    testPackage,
    patrolCliAvailable: true,
    patrolCliVersion,
    targetDeclaresPatrol: targetInfo.declaresPatrol,
    targetDeclaresIntegrationTest: targetInfo.declaresIntegrationTest,
    integrationTestFiles: targetInfo.integrationTestFiles,
    testApkInstalledOnDevice: true,
    ready: true,
    status: 'ready',
    boundary: `Patrol instrumentation ready for exact allowlisted test package "${testPackage}"`,
  };
}

/** Execute allowlisted `<grantedPkg>.test` Patrol instrumentation ONLY when probe confirms readiness. */
export async function runPatrolInstrumentation(opts: {
  broker: DeviceBroker;
  repoDir?: string;
  runner?: string;
  targetTest?: string;
  extra?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{status: 'passed' | 'failed' | 'blocked'; probe: PatrolProbeResult; output?: string; error?: string}> {
  const probe = await runPatrolProbe({broker: opts.broker, repoDir: opts.repoDir, signal: opts.signal});
  if (!probe.ready) {
    return {status: 'blocked', probe, error: probe.boundary};
  }
  const args = buildPatrolInstrumentArgs({
    grantedPkg: probe.grantedPackage,
    testPkg: probe.testPackage,
    runner: opts.runner,
    targetTest: opts.targetTest,
    extra: opts.extra,
  });
  const res = await opts.broker.adb(args, {timeout: opts.timeoutMs ?? 120_000});
  const output = (res.stdout + '\n' + res.stderr).trim().slice(0, 16_000);
  const ok = res.code === 0 && /\bOK\s*\(\d+\s+tests?\)/i.test(output) && !/\bFAILURES!!!\b/i.test(output);
  return {
    status: ok ? 'passed' : 'failed',
    probe,
    output,
    ...(ok ? {} : {error: `Patrol instrumentation exited with code ${res.code}`}),
  };
}

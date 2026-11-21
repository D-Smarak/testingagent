/**
 * Live hardware exercise for `mobile-explore` against an authorized local dev APK on an attached Android device.
 *
 * Runs directly through DeviceBroker + mobileExplore without mutating the coordinator database or OpenBao,
 * so it can verify physical-device flows safely alongside other Phase A work.
 *
 * Usage:
 *   TESTINGAGENT_ROOT=/path/to/testingagent npx tsx scripts/phase-a/mobile-explore-live.ts \
 *     [--mode auto|signin|signup|none] [--goal "..."] [--steps 20] [--minutes 12] [--model codex:gpt-6-luna] \
 *     [--clear-state] [--install] [--seed-ephemeral] [--label run-name]
 *     [--flavor dev|phase1] [--build-job <id> --build-sha <sha256>]   (verified local build from flutter-build-live.ts)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {parseProject} from '../../packages/contracts/src/index.ts';
import {androidDevices} from '../../packages/worker/src/android/adb.ts';
import {mobileExplore} from '../../packages/worker/src/engines/flutter/explore.ts';
import {state} from '../../packages/worker/src/runtime.ts';
import {credentialResolver} from '../../packages/worker/src/shared/credentials.ts';

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name: string) => argv.includes(name);

const mode = (flag('--mode') ?? 'auto') as 'auto' | 'signin' | 'signup' | 'none';
const goal = flag('--goal');
const maxSteps = Number(flag('--steps') ?? 18);
const maxMinutes = Number(flag('--minutes') ?? 12);
const model = flag('--model') ?? 'codex:gpt-6-luna';
const clearState = has('--clear-state');
const doInstall = has('--install');
const seedEphemeral = has('--seed-ephemeral');
const label = (flag('--label') ?? `${mode}-${Date.now()}`).replace(/[^a-z0-9_-]/gi, '-');

const manifestPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../targets/nepolive/project.json');
const parsed = parseProject(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
if (parsed.version !== 2) throw Error('Expected v2 manifest');
const project = parsed.value;
const envCfg = project.environments.find(e => e.name === 'local');
const target = project.targets.find(t => t.kind === 'flutter');
if (!envCfg || !target || target.kind !== 'flutter') throw Error('Missing local Flutter target in manifest');
const flavorName = flag('--flavor') ?? 'dev';
const pkg = (target.flavors as Record<string, {packageName: string} | undefined>)[flavorName]?.packageName;
if (!pkg) throw Error(`Missing ${flavorName} flavor package`);

const devices = await androidDevices();
const deviceId = flag('--device') ?? devices[0]?.id;
if (!deviceId) throw Error('No authorized Android device attached');

// Optionally seed a fresh disposable synthetic account directly in isolated nepolive_ta_api (leaves ta_user_a untouched).
let ephemeralCreds: {email: string; password: string; username: string} | undefined;
if (seedEphemeral) {
  const inspect = spawnSync('podman', ['inspect', 'nepolive_ta_api', '--format', '{{index .Config.Labels "com.docker.compose.project"}}'], {encoding: 'utf8'});
  if (inspect.status !== 0 || inspect.stdout.trim() !== 'nepolive-ta') throw Error('nepolive_ta_api is not part of isolated nepolive-ta project');
  const suffix = crypto.randomBytes(4).toString('hex');
  ephemeralCreds = {
    username: `ta_mob_seed_${suffix}`,
    email: `ta-mob-seed-${suffix}@testingagent.invalid`,
    password: `Ta9@${crypto.randomBytes(9).toString('base64url')}`,
  };
  const py = [
    'import json, sys',
    'from django.contrib.auth import get_user_model',
    'a = json.load(sys.stdin)',
    'assert a["email"].endswith("@testingagent.invalid")',
    'User = get_user_model()',
    'u = User(username=a["username"], email=a["email"], is_email_verified=True, is_active=True)',
    'if hasattr(u, "first_name"): u.first_name = "Testing"',
    'if hasattr(u, "last_name"): u.last_name = "Explorer"',
    'u.set_password(a["password"]); u.save()',
    'print("seeded", u.username)',
  ].join('\n');
  const seed = spawnSync('podman', ['exec', '-i', 'nepolive_ta_api', 'python', 'manage.py', 'shell', '-c', py], {input: JSON.stringify(ephemeralCreds), encoding: 'utf8', timeout: 60_000});
  if (seed.status !== 0) throw Error('Ephemeral account seed failed: ' + seed.stderr.slice(-400));
  console.log('Seeded isolated synthetic account:', ephemeralCreds.username, '(password not printed)');
}

// Install in-memory credential resolver only for this standalone live check (never touches OpenBao).
const origResolve = credentialResolver.resolve;
credentialResolver.resolve = async (_job, ref) => {
  if (ephemeralCreds && ref.includes('/user-a')) return {email: ephemeralCreds.email, password: ephemeralCreds.password, username: ephemeralCreds.username};
  throw Error('Standalone live check does not read OpenBao directly; pass --seed-ephemeral or --mode signup');
};

// Locate latest verified local APK metadata (used for --install verification and TA_RUN_ID log correlation).
let buildJobId: string | undefined = flag('--build-job');
let buildSha256: string | undefined = flag('--build-sha');
const liveRunFile = path.join(state, 'reports/phase-a/A3/live-run.json');
if (!buildJobId && fs.existsSync(liveRunFile)) {
  const a3 = JSON.parse(fs.readFileSync(liveRunFile, 'utf8'));
  buildJobId = a3.timingBuildJobId ?? a3.buildJobId;
  buildSha256 = a3.timingBuild?.details?.sha256 ?? a3.build?.details?.sha256;
}
if (doInstall && (!buildJobId || !buildSha256)) throw Error('Could not find verified cached APK metadata in A3/live-run.json');

process.env.TESTINGAGENT_MOBILE_VERBOSE = '1';

const jobId = crypto.randomUUID();
const job = {
  id: jobId,
  engine: 'mobile-explore',
  device_id: deviceId,
  target_id: target.id,
  packageName: pkg,
  project,
  environment: {name: envCfg.name, kind: envCfg.kind, config: envCfg, safety: envCfg.safety},
  input: {
    authMode: mode,
    goal,
    maxSteps,
    maxMinutes,
    model,
    clearState,
    skipInstall: !doInstall,
    ...(buildJobId ? {buildJobId} : {}),
    ...(doInstall ? {buildSha256} : {}),
  },
};

console.log(JSON.stringify({jobId, deviceId, pkg, flavor: flavorName, buildJobId, mode, goal: goal ?? '(autonomous)', maxSteps, model, clearState, doInstall}, null, 2));

try {
  const result = await mobileExplore(job);
  const outDir = path.join(state, 'reports/phase-a/mobile-explore', label);
  fs.mkdirSync(outDir, {recursive: true});
  const copied: string[] = [];
  for (const item of result.evidence ?? []) {
    if (item?.path && fs.existsSync(item.path)) {
      const dest = path.join(outDir, item.name);
      fs.copyFileSync(item.path, dest);
      copied.push(dest);
    }
  }
  const report = {
    time: new Date().toISOString(),
    jobId, deviceId, pkg, flavor: flavorName, buildJobId: buildJobId ?? null, mode, goal: goal ?? null, model, clearState, doInstall,
    status: result.status,
    summary: result.summary,
    details: result.details,
    assertions: result.assertions ?? [],
    evidenceFiles: copied,
  };
  const reportPath = path.join(outDir, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log('\n=== RESULT ===');
  console.log(JSON.stringify({status: result.status, summary: result.summary, details: result.details, assertionsCount: (result.assertions ?? []).length, reportPath}, null, 2));
} finally {
  credentialResolver.resolve = origResolve;
}

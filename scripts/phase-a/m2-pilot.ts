#!/usr/bin/env tsx
/**
 * M2/M3 Controlled 3-Arm Pilot Runner (Rule-based vs. fast-check vs. AI-assisted) on `ta-small-phone` or physical device.
 *
 * Local `nepolive-ta` only; identical DB/MinIO/Redis restores before every arm; identical time/step
 * budget; 3/3 deterministic replay verification (0 LLM calls, runtime in-memory auth bootstrap from OpenBao)
 * kept strictly in `.state/reports/phase-a/M2/quarantine/`.
 *
 * Usage:
 *   npx tsx scripts/phase-a/m2-pilot.ts --build-job <uuid> --build-sha256 <sha256> [--snapshot post-pull-seed-2026-11-23] [--minutes 4] [--steps 40] [--seed 20261123] [--arms rule,fast-check,ai] [--unauth-steps 0] [--sweep-routes] [--device <serial>]
 */
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {root, state, runtime} from '../../apps/coordinator/src/config.ts';
import {assertTargetPath, readSecret} from '../../apps/coordinator/src/secrets/bao.ts';
import {server} from '../../packages/cli/src/api.ts';
import {DeviceBroker} from '../../packages/worker/src/android/broker.ts';
import {executeReplayWithAuth} from '../../packages/worker/src/engines/flutter/promotion.ts';

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

// M7: `--report-subdir reports/phase-a/M7/<name>` keeps M7 baselines apart from the M2 pilot reports.
const REPORT_SUBDIR = arg('report-subdir', 'reports/phase-a/M2')!;
if (!/^reports\/phase-a\/[A-Za-z0-9_./-]{1,120}$/.test(REPORT_SUBDIR) || REPORT_SUBDIR.includes('..')) throw Error('--report-subdir must stay under reports/phase-a/');
const OUT_DIR = path.join(state, REPORT_SUBDIR);
/** M7: extra mobile-explore input merged last (e.g. '{"model":"explabs/deepseek-v4.1-flash","systemOne":{"mode":"shadow"}}'). */
const EXTRA_INPUT: Record<string, unknown> = arg('extra-input') ? JSON.parse(arg('extra-input')!) : {};
const QUARANTINE_DIR = path.join(OUT_DIR, 'quarantine');
const SNAPSHOT = arg('snapshot', 'post-pull-seed-2026-11-23')!;
const MINUTES = Number(arg('minutes', '4'));
const STEPS = Number(arg('steps', '40'));
const SEED = Number(arg('seed', '20261123'));
const ARMS = (arg('arms', 'rule,fast-check,ai')!).split(',').filter(Boolean) as ('rule' | 'fast-check' | 'ai')[];
const SKIP_RESTORE = process.argv.includes('--skip-restore');
const SWEEP_ROUTES = process.argv.includes('--sweep-routes');
const UNAUTH_STEPS = Number(arg('unauth-steps', '0'));
const DEVICE_ARG = arg('device');
const REPLAY_TRIALS = Number(arg('replay-trials', '3'));
const PKG = 'com.nepolive.nepo_live.dev';

async function api(p: string, body?: unknown, method?: string) {
  const headers: Record<string, string> = {
    authorization: 'Bearer ' + runtime.adminToken,
    connection: 'close',
    ...(body !== undefined ? {'content-type': 'application/json'} : {}),
  };
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(`${server}/api/v1${p}`, {
        method: method ?? (body !== undefined ? 'POST' : 'GET'),
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await r.text();
      let result: any;
      try { result = JSON.parse(text); } catch { result = {error: text}; }
      if (!r.ok) throw Error(result?.error || `API ${r.status}`);
      return result;
    } catch (e: any) {
      lastErr = e;
      const code = e?.cause?.code ?? e?.code ?? '';
      if (attempt === 0 && (code === 'UND_ERR_SOCKET' || code === 'ECONNRESET')) {
        await new Promise(r => setTimeout(r, 300));
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

function sh(cmd: string, args: string[], label: string): Promise<string> {
  console.log(`[pilot] ${label}: ${cmd} ${args.join(' ')}`);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {cwd: root, stdio: ['ignore', 'pipe', 'pipe']});
    let out = '', err = '';
    child.stdout.on('data', d => { out += String(d); });
    child.stderr.on('data', d => { err += String(d); });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) reject(Error(`${label} failed (exit ${code}): ${(err || out).slice(-400)}`));
      else resolve(out);
    });
  });
}

async function restoreSnapshot(name: string) {
  if (SKIP_RESTORE) { console.log('[pilot] skipping restore (--skip-restore)'); return; }
  const t0 = Date.now();
  await sh('python3', ['-B', 'targets/nepolive/fixtures/m1_fixtures.py', 'restore', name], `restore snapshot ${name}`);
  console.log(`[pilot] restored ${name} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

async function waitJob(id: string) {
  for (;;) {
    const j = await api('/jobs/' + id);
    if (['passed', 'failed', 'blocked', 'cancelled'].includes(j.status)) return j;
    await new Promise(r => setTimeout(r, 3000));
  }
}

async function fetchArtifactText(id: string) {
  const r = await fetch(`${server}/api/v1/artifacts/${id}`, {headers: {authorization: 'Bearer ' + runtime.adminToken, connection: 'close'}});
  if (!r.ok) throw Error(`Artifact ${id} HTTP ${r.status}`);
  return r.text();
}

/** Resolve synthetic account credentials in memory through OpenBao (never logged or persisted). */
async function resolveInMemoryCreds(manifest: any, role: string): Promise<{email?: string; password?: string; phone?: string}> {
  const env = (manifest.environments ?? []).find((e: any) => e.name === 'local');
  const ref = env?.accounts?.[role];
  if (typeof ref !== 'string' || !ref.startsWith('bao:')) return {};
  try {
    const data = await readSecret(assertTargetPath(ref.slice(4)));
    return {
      email: typeof data.email === 'string' ? data.email : undefined,
      password: typeof data.password === 'string' ? data.password : undefined,
      phone: typeof data.phone === 'string' ? data.phone : undefined,
    };
  } catch (e: any) {
    console.warn(`[pilot] OpenBao lookup for ${role} unavailable: ${String(e?.message ?? e).slice(0, 120)}`);
    return {};
  }
}

async function main() {
  fs.mkdirSync(QUARANTINE_DIR, {recursive: true});
  const buildJobId = arg('build-job', '467624ee-dfa4-4de6-be6b-71b398ac28ca')!;
  const buildSha256 = arg('build-sha256', '05cf8438b662b25ecd5e4d3925be03fe24c8b4a938fadbf3b183a8814194c542')!;

  // Sync updated NepoLive manifest (with M2/M3 explorer config) into the coordinator.
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
  const project = await api('/projects', manifest);
  console.log(`[pilot] synced project ${project.name} (${project.id})`);

  const flutterTarget = (manifest.targets ?? []).find((t: any) => t.id === 'nepolive-android');
  const explorerCfg = flutterTarget?.explorer ?? {};
  const authRole = explorerCfg.authRole ?? 'userA';
  const creds = await resolveInMemoryCreds(manifest, authRole);

  // Find connected target device (`--device` if specified, otherwise `ta-small-phone` AVD).
  const devices: any[] = await api('/devices');
  const targetDevice = DEVICE_ARG
    ? devices.find(d => d.id === DEVICE_ARG && d.info?.status === 'connected')
    : devices.find(d => d.avd_name === 'ta-small-phone' && d.info?.status === 'connected');
  if (!targetDevice) {
    throw Error(DEVICE_ARG
      ? `Device ${DEVICE_ARG} is not connected in coordinator`
      : 'ta-small-phone is not connected in coordinator; start it with `bin/testingagent device avd start ta-small-phone`');
  }
  if (!(targetDevice.grants ?? []).includes(PKG)) {
    throw Error(`Device ${targetDevice.id} lacks an explicit grant for ${PKG}; run \`bin/testingagent device grant ${targetDevice.id} ${PKG}\``);
  }
  const deviceLabel = targetDevice.avd_name || targetDevice.id;
  console.log(`[pilot] using device ${targetDevice.id} (${deviceLabel})`);

  const armResults: any[] = [];

  for (const arm of ARMS) {
    console.log(`\n========== M2/M3 PILOT ARM: ${arm} ==========`);
    await restoreSnapshot(SNAPSHOT);
    const created = await api('/jobs', {
      projectId: project.id,
      engine: 'mobile-explore',
      environment: 'local',
      targetId: 'nepolive-android',
      deviceId: targetDevice.id,
      packageName: PKG,
      maxAttempts: 1,
      input: {
        buildJobId,
        buildSha256,
        strategy: arm,
        maxSteps: STEPS,
        maxMinutes: MINUTES,
        seed: SEED,
        clearState: true,
        authenticate: true,
        runOracles: true,
        shrinkOnFailure: true,
        aiMultiStep: true,
        exportDartTest: true,
        unauthPrePassSteps: UNAUTH_STEPS,
        sweepAllRoutes: SWEEP_ROUTES,
        maxModelCalls: 14,
        aiStallThreshold: 3,
        permissions: explorerCfg.permissions ?? {notifications: 'allow', location: 'allow', medialibrary: 'allow', camera: 'allow', microphone: 'allow', bluetooth: 'allow'},
        ...EXTRA_INPUT,
      },
    });
    console.log(`[pilot] queued ${arm} job ${created.id}; waiting...`);
    const finished = await waitJob(created.id);
    console.log(`[pilot] ${arm} finished: status=${finished.status} — ${finished.result?.summary}`);

    const reportArt = (finished.artifacts ?? []).find((a: any) => a.name === 'mobile-explore.json');
    const fullReport = reportArt ? JSON.parse(await fetchArtifactText(reportArt.id)) : {};
    console.log(`[pilot] ${arm} metrics: bootstrapSucceeded=${fullReport.bootstrapSucceeded} routes=${fullReport.uniqueRoutes}/${fullReport.routeCatalogCount} states=${fullReport.uniqueAbstractStates} apiOps=${fullReport.correlatedApi?.uniqueApiOpsCount}/${fullReport.correlatedApi?.totalKnownApiOps} defects=${fullReport.confirmedDefectsCount} cards=${fullReport.decisionCardsCount} modelCalls=${fullReport.modelStats?.calls ?? 0}`);
    const replayArt = (finished.artifacts ?? []).find((a: any) => a.name === 'replay-journey.yaml');
    const dartArt = (finished.artifacts ?? []).find((a: any) => a.name === 'replay_journey_test.dart');
    if (dartArt) {
      const dartText = await fetchArtifactText(dartArt.id);
      fs.writeFileSync(path.join(QUARANTINE_DIR, `${arm}_replay_journey_test.dart`), dartText);
    }

    const journeyMeta = (fullReport.exportedReplays ?? []).find((r: any) => r.name === 'replay-journey.yaml');
    const requiresAuth = Boolean(journeyMeta?.requiresAuth ?? fullReport.bootstrapSucceeded);

    let replayResult: {artifact?: string; dartArtifact?: string; trials: number; passed: number; ratePct: number; runs: any[]} = {
      trials: 0, passed: 0, ratePct: 0, runs: [],
      ...(dartArt ? {dartArtifact: path.relative(root, path.join(QUARANTINE_DIR, `${arm}_replay_journey_test.dart`))} : {}),
    };
    if (replayArt && REPLAY_TRIALS > 0) {
      const yamlText = await fetchArtifactText(replayArt.id);
      const qFile = path.join(QUARANTINE_DIR, `${arm}-replay-journey.yaml`);
      fs.writeFileSync(qFile, yamlText);
      replayResult.artifact = path.relative(root, qFile);
      const broker = new DeviceBroker(targetDevice.id, PKG);
      const revList = await broker.adb(['reverse', '--list']);
      const addedRev = !/\btcp:8443\b/.test(revList.stdout);
      if (addedRev) await broker.adb(['reverse', '--no-rebind', 'tcp:8443', 'tcp:8443']);
      try {
        for (let t = 1; t <= REPLAY_TRIALS; t++) {
          await restoreSnapshot(SNAPSHOT);
          const runRes = await executeReplayWithAuth({
            serial: targetDevice.id,
            pkg: PKG,
            yamlText,
            clearState: true,
            permissions: explorerCfg.permissions,
            authSteps: requiresAuth ? explorerCfg.authSteps : undefined,
            creds: requiresAuth ? creds : undefined,
            links: flutterTarget?.deepLinks ?? {schemes: ['nepolive'], hosts: []},
          });
          replayResult.trials++;
          if (runRes.passed) replayResult.passed++;
          replayResult.runs.push({trial: t, ...runRes});
          console.log(`[pilot] ${arm} replay trial ${t}/${REPLAY_TRIALS}: ${runRes.passed ? 'PASS' : 'FAIL'} (${runRes.stepsRan}/${runRes.totalSteps}, authRan=${runRes.authRan})${runRes.error ? ' ' + runRes.error : ''}`);
        }
      } finally {
        if (addedRev) await broker.adb(['reverse', '--remove', 'tcp:8443']).catch(() => undefined);
      }
      replayResult.ratePct = replayResult.trials ? Number(((replayResult.passed / replayResult.trials) * 100).toFixed(1)) : 0;
    }

    const record = {
      arm,
      jobId: finished.id,
      status: finished.status,
      summary: finished.result?.summary,
      metrics: {
        bootstrapSucceeded: fullReport.bootstrapSucceeded ?? false,
        durationSeconds: fullReport.durationSeconds,
        actionsExecuted: fullReport.actionsExecuted,
        actionsPerMinute: fullReport.actionsPerMinute,
        uniqueAbstractStates: fullReport.uniqueAbstractStates,
        uniqueRoutes: fullReport.uniqueRoutes,
        routeCatalogCount: fullReport.routeCatalogCount,
        routeCoveragePct: fullReport.routeCoveragePct,
        routes: fullReport.routes,
        catalogSweep: fullReport.catalogSweep,
        correlatedApiRequests: fullReport.correlatedApi?.observedRequests ?? 0,
        uniqueApiOpsCount: fullReport.correlatedApi?.uniqueApiOpsCount ?? 0,
        totalKnownApiOps: fullReport.correlatedApi?.totalKnownApiOps ?? 0,
        apiCoveragePct: fullReport.correlatedApi?.apiCoveragePct ?? 0,
        pollingStormsCount: fullReport.correlatedApi?.pollingStorms?.length ?? 0,
        slowEndpointsCount: fullReport.correlatedApi?.slowEndpoints?.length ?? 0,
        duplicateBurstsCount: fullReport.correlatedApi?.duplicateBursts?.length ?? 0,
        confirmedDefectsCount: fullReport.confirmedDefectsCount ?? 0,
        assertions: finished.assertions ?? [],
        falsePasses: fullReport.falsePasses ?? 0,
        decisionCardsCount: fullReport.decisionCardsCount ?? 0,
        decisionCards: fullReport.decisionCards ?? [],
        hostMemoryMiB: fullReport.hostMemoryMiB,
        modelStats: fullReport.modelStats,
        oracles: fullReport.oracles ?? [],
        exportedReplays: fullReport.exportedReplays ?? [],
        replayability: replayResult,
      },
    };
    armResults.push(record);
    fs.writeFileSync(path.join(OUT_DIR, `arm-${arm}.json`), JSON.stringify({record, fullReport}, null, 2) + '\n');
  }

  const pilotOut = {
    recordedAt: new Date().toISOString(),
    device: {id: targetDevice.id, avdName: targetDevice.avd_name ?? null},
    build: {buildJobId, buildSha256},
    snapshot: SNAPSHOT,
    budget: {maxMinutes: MINUTES, maxSteps: STEPS, seed: SEED, unauthPrePassSteps: UNAUTH_STEPS, sweepAllRoutes: SWEEP_ROUTES},
    arms: armResults,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'pilot-3arm.json'), JSON.stringify(pilotOut, null, 2) + '\n');

  const md = [
    '# M2/M3 — Controlled 3-Arm Mobile Exploration Pilot',
    '',
    `Recorded: **${pilotOut.recordedAt}** on \`${deviceLabel}\` (\`${targetDevice.id}\`), snapshot \`${SNAPSHOT}\`, build \`${buildJobId.slice(0, 8)}\`, budget **${MINUTES} min / ${STEPS} steps**, seed \`${SEED}\`.`,
    '',
    '| Metric | Rule-based (`rule`) | `fast-check` (`fast-check`) | AI-assisted (`ai`) |',
    '| :--- | :---: | :---: | :---: |',
    ...([
      ['Job ID', (r: any) => `\`${r.jobId.slice(0, 8)}\``],
      ['Status', (r: any) => r.status],
      ['Duration (s)', (r: any) => String(r.metrics.durationSeconds ?? '-')],
      ['Actions / min', (r: any) => `${r.metrics.actionsPerMinute ?? '-'} (${r.metrics.actionsExecuted ?? 0} actions)`],
      ['Unique abstract screens', (r: any) => String(r.metrics.uniqueAbstractStates ?? 0)],
      ['`TA_ROUTE` coverage', (r: any) => `${r.metrics.uniqueRoutes ?? 0}/${r.metrics.routeCatalogCount ?? 213} (${r.metrics.routeCoveragePct ?? 0}%)`],
      ['Correlated API ops reached', (r: any) => `${r.metrics.uniqueApiOpsCount ?? 0}/${r.metrics.totalKnownApiOps ?? 0} (${r.metrics.apiCoveragePct ?? 0}%)`],
      ['Confirmed unique defects', (r: any) => String(r.metrics.confirmedDefectsCount ?? 0)],
      ['False passes', (r: any) => String(r.metrics.falsePasses ?? 0)],
      ['Owner Decision Cards', (r: any) => String(r.metrics.decisionCardsCount ?? 0)],
      ['3/3 Replayability (0 LLM)', (r: any) => r.metrics.replayability.trials ? `${r.metrics.replayability.passed}/${r.metrics.replayability.trials} (${r.metrics.replayability.ratePct}%)` : 'n/a'],
      ['Host RAM min free (MiB)', (r: any) => String(r.metrics.hostMemoryMiB?.min ?? '-')],
      ['Model calls / API spend', (r: any) => `${r.metrics.modelStats?.calls ?? 0} calls / \\$${r.metrics.modelStats?.estimatedUsd ?? 0}`],
    ] as [string, (r: any) => string][]).map(([label, fn]) => {
      const cells = ['rule', 'fast-check', 'ai'].map(a => {
        const found = armResults.find(x => x.arm === a);
        return found ? fn(found) : '-';
      });
      return `| ${label} | ${cells.join(' | ')} |`;
    }),
    '',
  ].join('\n');
  fs.writeFileSync(path.join(OUT_DIR, 'summary.md'), md + '\n');
  console.log('\n[pilot] wrote', path.join(OUT_DIR, 'pilot-3arm.json'), 'and summary.md');
}

main().catch(err => {
  console.error('[pilot] ERROR:', err);
  process.exit(1);
});

#!/usr/bin/env tsx
/**
 * M2-Fix + M3 + M4 + M5 Live End-to-End Verification Script on `ta-small-phone` (or physical device).
 *
 * Verifies:
 *  1. `mobile-explore` (ai + unauthPrePassSteps + IME-occlusion fix + Shop-tab local unblock +
 *     2xx polling-storm / slow-API detection + timestamp-correlated Flutter errors + accessibility-audit.json +
 *     live on-device 213/213 GoRouter catalog sweep + YAML & Flutter integration_test Dart export).
 *  2. 3/3 deterministic quarantined replay verification (0 LLM calls, secret-free runtime OpenBao auth
 *     against fresh DB/MinIO/Redis snapshot restores) + Postgres `/api/v1/quarantine/:id/verify`.
 *  3. M3 `android-profile` (`perfetto: true` + gfxinfo jank histogram + frame phases/PSS/CPU).
 *  4. M3 Patrol honest fail-closed readiness probe (`runPatrolProbe`).
 *  5. Live Coordinator M4/M5 APIs (`coverage/ledger`, `kanban`, `brd`, `analytics`, `replay`, `handoff-report`).
 */
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {root, state, runtime} from '../../apps/coordinator/src/config.ts';
import {assertTargetPath, readSecret} from '../../apps/coordinator/src/secrets/bao.ts';
import {server} from '../../packages/cli/src/api.ts';
import {DeviceBroker} from '../../packages/worker/src/android/broker.ts';
import {executeReplayWithAuth} from '../../packages/worker/src/engines/flutter/promotion.ts';
import {runPatrolProbe} from '../../packages/worker/src/engines/flutter/patrol.ts';

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const OUT_DIR = path.join(state, 'reports/phase-a/M3');
const QUARANTINE_DIR = path.join(OUT_DIR, 'quarantine');
const SNAPSHOT = arg('snapshot', 'post-pull-seed-2026-11-23')!;
const PKG = 'com.nepolive.nepo_live.dev';
const BUILD_JOB_ID = arg('build-job')!;
const BUILD_SHA256 = arg('build-sha256')!;
const REPLAY_TRIALS = Number(arg('replay-trials', '3'));

if (!BUILD_JOB_ID || !BUILD_SHA256) {
  throw Error('Provide --build-job <uuid> and --build-sha256 <sha256>');
}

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
  console.log(`[m3] ${label}: ${cmd} ${args.join(' ')}`);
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
  const t0 = Date.now();
  await sh('python3', ['-B', 'targets/nepolive/fixtures/m1_fixtures.py', 'restore', name], `restore ${name}`);
  console.log(`[m3] restored ${name} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

async function waitJob(id: string) {
  for (;;) {
    const j = await api('/jobs/' + id);
    if (['passed', 'failed', 'blocked', 'cancelled'].includes(j.status)) return j;
    await new Promise(r => setTimeout(r, 4000));
  }
}

async function fetchArtifactText(id: string) {
  const r = await fetch(`${server}/api/v1/artifacts/${id}`, {
    headers: {authorization: 'Bearer ' + runtime.adminToken, connection: 'close'},
  });
  if (!r.ok) throw Error(`Artifact ${id} HTTP ${r.status}`);
  return r.text();
}

async function resolveCreds(manifest: any, role: string) {
  const env = (manifest.environments ?? []).find((e: any) => e.name === 'local');
  const ref = env?.accounts?.[role];
  if (typeof ref !== 'string' || !ref.startsWith('bao:')) return {};
  const data = await readSecret(assertTargetPath(ref.slice(4)));
  return {
    email: typeof data.email === 'string' ? data.email : undefined,
    password: typeof data.password === 'string' ? data.password : undefined,
    phone: typeof data.phone === 'string' ? data.phone : undefined,
  };
}

async function main() {
  fs.mkdirSync(QUARANTINE_DIR, {recursive: true});
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
  const project = await api('/projects', manifest);
  const flutterTarget = (manifest.targets ?? []).find((t: any) => t.id === 'nepolive-android');
  const explorerCfg = flutterTarget?.explorer ?? {};
  const creds = await resolveCreds(manifest, explorerCfg.authRole ?? 'userA');

  const devices: any[] = await api('/devices');
  const dev = devices.find(d => d.avd_name === 'ta-small-phone' && d.info?.status === 'connected');
  if (!dev) throw Error('ta-small-phone is not connected in coordinator');
  if (!(dev.grants ?? []).includes(PKG)) {
    throw Error(`Device ${dev.id} lacks an explicit grant for ${PKG}; run \`bin/testingagent device grant ${dev.id} ${PKG}\``);
  }
  console.log(`[m3] device=${dev.id} (${dev.avd_name}) build=${BUILD_JOB_ID.slice(0, 8)}`);

  // 1. Live mobile-explore with M2 fixes + 213/213 GoRouter catalog sweep + Dart export.
  const exploreQueued = await api('/jobs', {
    projectId: project.id,
    engine: 'mobile-explore',
    environment: 'local',
    targetId: 'nepolive-android',
    deviceId: dev.id,
    packageName: PKG,
    maxAttempts: 1,
    input: {
      buildJobId: BUILD_JOB_ID,
      buildSha256: BUILD_SHA256,
      strategy: 'ai',
      maxSteps: 28,
      maxMinutes: 6,
      seed: 20261124,
      clearState: true,
      authenticate: true,
      unauthPrePassSteps: 6,
      sweepAllRoutes: true,
      aiMultiStep: true,
      exportDartTest: true,
      runOracles: true,
      shrinkOnFailure: true,
      maxModelCalls: 12,
      aiStallThreshold: 3,
      permissions: explorerCfg.permissions,
    },
  });
  console.log(`[m3] queued mobile-explore ${exploreQueued.id} (ai + unauthPrePass + 213-route sweep + Dart export)...`);
  const exploreDone = await waitJob(exploreQueued.id);
  console.log(`[m3] mobile-explore DONE: status=${exploreDone.status} — ${exploreDone.result?.summary}`);

  const findArt = (job: any, name: string) => (job.artifacts ?? []).find((a: any) => a.name === name);
  const reportArt = findArt(exploreDone, 'mobile-explore.json');
  const fullReport = reportArt ? JSON.parse(await fetchArtifactText(reportArt.id)) : {};
  const catalogArt = findArt(exploreDone, 'route-catalog-audit.json');
  const routeAudit = catalogArt ? JSON.parse(await fetchArtifactText(catalogArt.id)) : null;
  const a11yArt = findArt(exploreDone, 'accessibility-audit.json');
  const a11yAudit = a11yArt ? JSON.parse(await fetchArtifactText(a11yArt.id)) : null;
  const replayArt = findArt(exploreDone, 'replay-journey.yaml');
  const dartArt = findArt(exploreDone, 'replay_journey_test.dart');
  const fltErrArt = findArt(exploreDone, 'flutter-errors.log');

  if (routeAudit) fs.writeFileSync(path.join(OUT_DIR, 'route-catalog-audit.json'), JSON.stringify(routeAudit, null, 2) + '\n');
  if (a11yAudit) fs.writeFileSync(path.join(OUT_DIR, 'accessibility-audit.json'), JSON.stringify(a11yAudit, null, 2) + '\n');
  if (dartArt) fs.writeFileSync(path.join(QUARANTINE_DIR, 'replay_journey_test.dart'), await fetchArtifactText(dartArt.id));

  console.log('[m3] explore highlights:', JSON.stringify({
    bootstrapSucceeded: fullReport.bootstrapSucceeded,
    uniqueRoutes: fullReport.uniqueRoutes,
    routeCatalogCount: fullReport.routeCatalogCount,
    liveRegisteredRoutesCount: fullReport.catalogSweep?.registeredRoutesCount ?? fullReport.liveRegisteredRoutesCount,
    catalogSweepCounts: fullReport.catalogSweep ?? routeAudit?.counts,
    correlatedApiOps: fullReport.correlatedApi?.uniqueApiOpsCount,
    pollingStorms: fullReport.correlatedApi?.pollingStorms?.length ?? 0,
    slowEndpoints: fullReport.correlatedApi?.slowEndpoints?.length ?? 0,
    flutterErrors: fullReport.flutterErrors,
    hasFlutterErrorsLog: Boolean(fltErrArt),
    hasA11yAudit: Boolean(a11yAudit),
    hasYamlReplay: Boolean(replayArt),
    hasDartTest: Boolean(dartArt),
    decisionCards: fullReport.decisionCardsCount,
    defects: fullReport.confirmedDefectsCount,
    falsePasses: fullReport.falsePasses,
    modelStats: fullReport.modelStats,
  }));

  // 2. 3/3 Deterministic Replay Verification (0 LLM calls, runtime secret-free auth bootstrap).
  const replayRuns: any[] = [];
  let replayPassed = 0;
  let replayYaml = '';
  if (replayArt && REPLAY_TRIALS > 0) {
    replayYaml = await fetchArtifactText(replayArt.id);
    fs.writeFileSync(path.join(QUARANTINE_DIR, 'replay-journey.yaml'), replayYaml);
    const journeyMeta = (fullReport.exportedReplays ?? []).find((r: any) => r.name === 'replay-journey.yaml');
    const requiresAuth = Boolean(journeyMeta?.requiresAuth ?? fullReport.bootstrapSucceeded);

    const broker = new DeviceBroker(dev.id, PKG);
    const revList = await broker.adb(['reverse', '--list']);
    const addedRev = !/\btcp:8443\b/.test(revList.stdout);
    if (addedRev) await broker.adb(['reverse', '--no-rebind', 'tcp:8443', 'tcp:8443']);
    try {
      for (let t = 1; t <= REPLAY_TRIALS; t++) {
        await restoreSnapshot(SNAPSHOT);
        const r = await executeReplayWithAuth({
          serial: dev.id,
          pkg: PKG,
          yamlText: replayYaml,
          clearState: true,
          permissions: explorerCfg.permissions,
          authSteps: requiresAuth ? explorerCfg.authSteps : undefined,
          creds: requiresAuth ? creds : undefined,
          links: flutterTarget?.deepLinks ?? {schemes: ['nepolive'], hosts: []},
        });
        if (r.passed) replayPassed++;
        replayRuns.push({trial: t, ...r});
        console.log(`[m3] replay trial ${t}/${REPLAY_TRIALS}: ${r.passed ? 'PASS' : 'FAIL'} (${r.stepsRan}/${r.totalSteps}, authRan=${r.authRan})${r.error ? ' ' + r.error : ''}`);
      }
    } finally {
      if (addedRev) await broker.adb(['reverse', '--remove', 'tcp:8443']).catch(() => undefined);
    }

    // Record 3/3 verification into Postgres quarantine table for this exact explore job (never fallback to an unrelated run).
    const qList: any[] = await api('/projects/nepolive/quarantine');
    const yamlRow = qList.find(q => q.job_id === exploreDone.id && q.format === 'maestro-yaml');
    if (yamlRow) {
      const verified = await api(`/quarantine/${yamlRow.id}/verify`, {
        replayTrials: replayRuns.length,
        replayPassed,
        runs: replayRuns,
      });
      console.log(`[m3] recorded quarantine verify for ${yamlRow.id}: status=${verified.status} (${verified.replay_passed}/${verified.replay_trials})`);
    }
  }

  // 3. M3 android-profile (cold-start + perfetto: true + gfxinfo jank histogram).
  const profQueued = await api('/jobs', {
    projectId: project.id,
    engine: 'android-profile',
    environment: 'local',
    targetId: 'nepolive-android',
    deviceId: dev.id,
    packageName: PKG,
    maxAttempts: 1,
    input: {operation: 'cold-start', seconds: 6, perfetto: true},
  });
  console.log(`[m3] queued android-profile ${profQueued.id} (cold-start, 6s, perfetto=true)...`);
  const profDone = await waitJob(profQueued.id);
  console.log(`[m3] android-profile DONE: status=${profDone.status} — ${profDone.result?.summary}`);
  console.log('[m3] profile details:', JSON.stringify(profDone.result?.details));

  // 4. M3 Patrol honest fail-closed readiness probe.
  const patrolBroker = new DeviceBroker(dev.id, PKG);
  const patrolProbe = await runPatrolProbe({
    broker: patrolBroker,
    repoDir: path.resolve(root, '../NepoLive/Nepolive-Flutter'),
  });
  console.log('[m3] patrol probe:', JSON.stringify(patrolProbe));

  // 5. Verify M4/M5 live coordinator endpoints populated with real run data.
  const [ledger, kanban, brd, analytics, replayApi, handoff] = await Promise.all([
    api('/projects/nepolive/coverage/ledger'),
    api('/projects/nepolive/kanban'),
    api('/projects/nepolive/brd'),
    api('/projects/nepolive/analytics'),
    api('/jobs/' + exploreDone.id + '/replay'),
    api('/projects/nepolive/handoff-report'),
  ]);

  console.log('[m3] LIVE LEDGER SUMMARY:', JSON.stringify(ledger.summary));
  console.log('[m3] LIVE KANBAN COUNTS:', JSON.stringify(
    Object.fromEntries(Object.entries(kanban.columns ?? {}).map(([k, v]: [string, any]) => [k, Array.isArray(v) ? v.length : Object.keys(v).length]))
  ));
  console.log('[m3] LIVE BRD RULES:', (brd.rules ?? []).length);
  console.log('[m3] LIVE REPLAY API:', JSON.stringify({
    traceSteps: (replayApi.trace ?? []).length,
    hasYaml: Boolean(replayApi.replayYaml),
    hasDart: Boolean(replayApi.replayDart),
    screenshots: (replayApi.screenshots ?? []).length,
  }));
  console.log('[m3] LIVE HANDOFF REPORT BYTES:', (handoff.markdown ?? '').length);

  const proof = {
    recordedAt: new Date().toISOString(),
    device: {id: dev.id, avdName: dev.avd_name},
    build: {buildJobId: BUILD_JOB_ID, buildSha256: BUILD_SHA256},
    exploreJob: {
      id: exploreDone.id,
      status: exploreDone.status,
      summary: exploreDone.result?.summary,
      report: fullReport,
    },
    replayVerification: {
      trials: replayRuns.length,
      passed: replayPassed,
      ratePct: replayRuns.length ? Number(((replayPassed / replayRuns.length) * 100).toFixed(1)) : 0,
      runs: replayRuns,
      yaml: replayYaml,
    },
    profileJob: {
      id: profDone.id,
      status: profDone.status,
      summary: profDone.result?.summary,
      details: profDone.result?.details,
    },
    patrolProbe,
    ledgerSummary: ledger.summary,
    brdRulesCount: (brd.rules ?? []).length,
    analytics,
    handoffReportBytes: (handoff.markdown ?? '').length,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'm3-live-proof.json'), JSON.stringify(proof, null, 2) + '\n');
  console.log('[m3] wrote', path.join(OUT_DIR, 'm3-live-proof.json'));
}

main().catch(err => {
  console.error('[m3] ERROR:', err);
  process.exit(1);
});

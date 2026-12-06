/**
 * W10 X2.4 (bar A2) — a campaign end to end on the gym (Tier S), with no manual step:
 *
 *   build ready (apk-import passes) → campaign (policy trigger) → slots on 3 devices, each from its part of the
 *   world-graph frontier → clean-room gate → cluster → rank → board → diagnosis → coverage report.
 *
 * Real coordinator code runs unchanged: `services/campaigns.ts` (wired to the EventBus with `attachCampaignEngine`,
 * as `startCampaignEngine` does), `services/job-create.ts` (policy, package allowlist, device grants),
 * `services/world-graph.ts` (merge and frontier) and the pure planner in `packages/contracts/src/campaigns.ts`.
 * The database is `SimCoordinatorDb` (in memory, see its header). The workers are simulated by `SimFleet`: it leases
 * queued jobs and runs them on the gym — `mobile-explore` with the real gym loop, `repro-gate-mobile` with the gym
 * clean-room gate (fresh instances, zero model calls), `diagnose` with a deterministic, model-free summary — then
 * uploads the result. Simulated parts are named in every report: this is Tier S evidence only.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import {campaignPolicySchema, clusterFindings, duplicateVisitShare, frontierExploreOptions, rankClusters, type SlotFinding} from '../../../packages/contracts/src/campaigns.ts';
import {mobileExploreInputSchema} from '../../../packages/contracts/src/mobile-explore.ts';
import {reproCandidateSchema, type ReproCandidate, type ReproSignal} from '../../../packages/contracts/src/reproducer.ts';
import {worldMergeBatchSchema} from '../../../packages/contracts/src/world-graph.ts';
import {attachCampaignEngine, campaignTick, onBuildReady, onJobFinished} from '../../../apps/coordinator/src/services/campaigns.ts';
import {EventBus, type BusEvent} from '../../../apps/coordinator/src/services/event-bus.ts';
import {createJob} from '../../../apps/coordinator/src/services/job-create.ts';
import {mergeWorldBatch} from '../../../apps/coordinator/src/services/world-graph.ts';
import {setting} from '../../../apps/coordinator/src/db/settings.ts';
import {resolvePlugins, type WorldCell, type WorldGraph} from '../../../packages/worker/src/engines/flutter/explore-driver.ts';
import {normalizeRoute, type ExploreStepAction} from '../../../packages/worker/src/engines/flutter/explore-graph.ts';
import {gymDefaultChecks} from '../../../packages/worker/src/gym/gym-checks.ts';
import {createGym} from '../../../packages/worker/src/gym/gym-driver.ts';
import {runExploreLoop} from '../../../packages/worker/src/gym/gym-explore.ts';
import {gymCleanRoomGate} from '../../../packages/worker/src/gym/gym-gate.ts';
import {defaultSlot} from '../../../packages/worker/src/gym/run.ts';
import type {GymShape} from '../../../packages/worker/src/gym/shape-model.ts';
import {SimCoordinatorDb} from './coordinator-db.ts';

export const SIM_WORKER = '00000000-0000-4000-8000-00000000c0de';
/** A pinned loopback certificate for the simulated synthetic lane (sim only: nothing here dials a socket). */
const SIM_CERT_SHA256 = 'c'.repeat(64);

/**
 * The simulated project's registration (Tier S only): a synthetic `local` lane on a loopback-HTTPS origin and the
 * TestingAgent pilot package. D-43 removed the W10 fixture project this used to read (`targets/ta-bench-mobile`); the
 * gym shape supplies the routes, so no app or backend is needed.
 */
export function gymSimProject() {
  return {
    schemaVersion: 2, name: 'ta-gym-sim', requirements: 'Tier S campaign simulator: a ta-gym shape behind the real coordinator campaign engine. Synthetic only.', repos: [],
    environments: [{name: 'local', kind: 'local', origin: 'https://127.0.0.1:18443', healthPath: '/healthz', safety: {allowMutatingHttp: true, allowClearState: true},
      accounts: {userA: 'bao:testingagent/targets/ta-gym-sim/local/accounts/user-a', userB: 'bao:testingagent/targets/ta-gym-sim/local/accounts/user-b'}}],
    targets: [{kind: 'flutter', id: 'gym-android', environment: 'local', repo: 'ta-gym-sim', androidPlatforms: ['android-arm64'],
      flavors: {sim: {packageName: 'internal.testingagent.pilot', entrypoint: 'lib/main.dart'}},
      explorer: {enabled: true, profile: 'm9-baseline', maxSteps: 300, maxMinutes: 10, denyActionPattern: 'delete|remove|logout|sign out|log out|deactivate|permanently|uninstall|pay now|block',
        authRole: 'userA', authSteps: [], authRoutePrefixes: ['/sign-in']}}],
    featureMap: [] as unknown[],
  };
}

/** World graph for one slot: records cells (with their latest untried count) for the coordinator merge. */
class SlotWorld implements WorldGraph {
  readonly cells = new Map<string, {route: string | null; untriedActions: number; visits: number}>();
  recordCell(c: {stateId: string; route: string | null; untriedActions: number}) {
    const prev = this.cells.get(c.stateId);
    this.cells.set(c.stateId, {route: c.route, untriedActions: c.untriedActions, visits: (prev?.visits ?? 0) + 1});
    return {newForBuild: !prev, newEver: !prev};
  }
  recordEdge() {}
  recordRecipe() {}
  frontier(): WorldCell[] { return []; }
  recipeTo() { return undefined; }
  async flush() {}
}

/** The closest contract signal for a gym symptom (the gym gate itself matches the finding signature). */
function signalFor(family: string, message: string): ReproSignal {
  if (family === 'crash') return {kind: 'crash'};
  if (family === 'api-5xx') return {kind: 'http-5xx', path: message.split(' ')[1]?.slice(0, 300)};
  if (family === 'error-screen') return {kind: 'flutter-error', pattern: 'error-screen'};
  return {kind: 'raw-error-text', pattern: family.slice(0, 200).padEnd(3, '-')};
}
/** The gym path as YAML (one JSON flow mapping per step; JSON is valid YAML). Typed secrets are never kept. */
export const pathToYaml = (p: readonly ExploreStepAction[]) => p.map(s => '- ' + JSON.stringify('text' in s && (s as any).isSecret ? {...s, text: '{{secret}}'} : s)).join('\n');
export const yamlToPath = (y: string, creds: {email: string; password: string}): ExploreStepAction[] =>
  y.split('\n').filter(l => l.startsWith('- ')).map(l => JSON.parse(l.slice(2))).map((s: any) => (s.text === '{{secret}}' ? {...s, text: /pass/i.test(s.label) ? creds.password : creds.email} : s));

/**
 * How slots use the planner's frontier part: `partitioned` = start on the part's route and stay in its regions (fence);
 * `start-only` = start on the part's route, no fence; `unpartitioned` = ignore the part (every slot starts at home).
 */
export type SimArm = 'partitioned' | 'start-only' | 'unpartitioned';
export type SimOptions = {shape: GymShape; seed: number; devices?: number; slotMinutes?: number; waves?: number; arm?: SimArm; outDir?: string; log?: (m: string) => void};

/** The gym's Feature Map: every concrete route of the shape (what a project's `featureMap[].routes` lists). */
export function gymFeatureMap(shape: GymShape) {
  // Sign-in and onboarding (guest-only) screens are not features; a real Feature Map does not list them either.
  const routes = shape.routes.filter(r => !r.needsArg && !r.pattern.includes(':') && r.gate !== 'guest').map(r => r.pattern);
  return [{id: 'gym-catalog', name: `${shape.name} route catalog`, summary: 'All concrete routes of the gym shape.', area: 'gym', routes, apiPrefixes: [], keyControls: [], brdRuleIds: []}];
}

export type SimReport = Awaited<ReturnType<typeof runCampaignE2E>>;

export async function runCampaignE2E(o: SimOptions) {
  const t0 = performance.now();
  const log = o.log ?? (() => {});
  const bus = new EventBus(() => new pg.Client({}));
  const events: BusEvent[] = [];
  bus.on('event', (e: BusEvent) => events.push(e));
  const db = new SimCoordinatorDb(bus);
  const q = db as unknown as pg.Pool;
  // The simulated project's registration (lane, package, policy), with the gym shape's route catalog as its Feature Map.
  const registered = gymSimProject();
  const guest = o.shape.routes.filter(r => r.gate === 'guest').map(r => r.pattern);
  const project = {...registered, featureMap: gymFeatureMap(o.shape),
    targets: registered.targets.map((t: any) => (t.kind === 'flutter' ? {...t, explorer: {...t.explorer, authRoutePrefixes: guest}} : t))};
  const arm: SimArm = o.arm ?? 'partitioned';
  const {projectId, environmentIds} = db.addProject(project);
  const nDevices = o.devices ?? 3, slotMinutes = o.slotMinutes ?? 5, waves = o.waves ?? 2;
  const devices = Array.from({length: nDevices}, (_, i) => `sim-gym-${i + 1}`);
  for (const id of devices) db.addDevice({id, workerId: SIM_WORKER, grants: ['internal.testingagent.pilot']});
  db.setSetting('campaigns', {enabled: true});
  db.setSetting('execution', {productionEnabled: false});
  const policy = campaignPolicySchema.parse({name: 'gym-e2e', triggers: ['build-ready'], spec: {
    environment: 'local', platform: 'gym', packageName: 'internal.testingagent.pilot', budgetDeviceMinutes: nDevices * slotMinutes * waves, slotMinutes,
    maxDevices: nDevices, arm: 'w10', seed: o.seed, input: {gymShape: o.shape.name}, diagnose: true}});
  db.t.campaign_policies.push({id: crypto.randomUUID(), project_id: projectId, environment_id: environmentIds.local, name: policy.name, enabled: true, triggers: policy.triggers,
    nightly_hour_utc: null, spec: policy.spec});

  // The engine, wired exactly as `startCampaignEngine` wires it (setting checked per event).
  const enabled = async () => (await setting('campaigns', q))?.enabled === true;
  const engine = attachCampaignEngine(bus, {
    buildReady: async id => { if (await enabled()) await onBuildReady(q, id, bus); },
    jobFinished: async id => { if (await enabled()) await onJobFinished(q, id, bus); },
  }, log);
  const settle = async () => { for (let i = 0; i < 4; i++) { await engine.idle(); await new Promise(r => setImmediate(r)); } };

  // --- Simulated workers -----------------------------------------------------------------------------------------
  const creds = {email: o.shape.account.email, password: o.shape.account.password};
  const perDeviceCells = new Map<string, Set<string>>(devices.map(d => [d, new Set<string>()]));
  const cellLog: {device: string; wave: number; cells: string[]; startRoute: string | null; regions: string[]; seeded: boolean; fenceReturns: number}[] = [];
  const routesVisited = new Set<string>(), plantsFired = new Set<string>(), plantsFound = new Set<string>();
  let reachable = 0, simMs = 0;
  const executed: {engine: string; jobId: string; status: string; summary: string}[] = [];

  async function run(job: any) {
    db.leaseJob(job.id, SIM_WORKER);
    const input = job.input ?? {};
    let result: {status: 'passed' | 'failed' | 'blocked'; summary: string; details?: Record<string, unknown>};
    if (job.engine === 'apk-import') {
      // The upload's identity (synthetic lane: APK sha256 and the loopback certificate pinned).
      result = {status: 'passed', summary: 'sim: imported the simulated APK', details: {sha256: input.sha256, mode: 'uploaded', source: 'upload', packageName: 'internal.testingagent.pilot',
        origin: 'https://127.0.0.1:18443', syntheticEnvironmentVerified: true, pinnedSha256: SIM_CERT_SHA256}};
    } else if (job.engine === 'mobile-explore') {
      const seed = Number(input.seed);
      const gym = createGym(o.shape, seed);
      const world = new SlotWorld();
      const plugins = resolvePlugins('w10', gym.driver, {checks: gymDefaultChecks(), world});
      // The worker's own reading of the slot input: the real job schema (fails on a malformed frontier) and the same
      // start/fence decision the device explorer makes (`frontierExploreOptions`).
      const parsed = mobileExploreInputSchema.parse(input);
      const frontier = parsed.campaign?.frontier ?? {regions: [] as string[], seeded: false};
      const device = frontierExploreOptions(parsed.campaign?.frontier);
      const startRoute: string | undefined = arm === 'unpartitioned' ? undefined : device.startRoute;
      const fence: string[] | undefined = arm === 'partitioned' ? device.fence?.regions : undefined;
      const res = await runExploreLoop(plugins, {...defaultSlot(o.shape, {minutes: Number(input.maxMinutes)}), seed, startRoute, fence, keepCells: true, keepFindingPaths: true,
        idle: ms => gym.driver.idle(ms)});
      await gym.driver.close();
      simMs += res.elapsedMs;
      for (const c of res.cells?.explore ?? []) perDeviceCells.get(job.device_id)!.add(c);
      cellLog.push({device: job.device_id, wave: Math.floor(Number(input.campaign?.ordinal ?? 0) / nDevices), cells: res.cells?.explore ?? [], startRoute: startRoute ?? null,
        regions: frontier.regions ?? [], seeded: frontier.seeded === true, fenceReturns: res.fenceReturns ?? 0});
      for (const r of gym.oracle.visitedRoutes()) routesVisited.add(r);
      reachable = gym.oracle.reachable.size;
      const fired = new Set(gym.oracle.firedPlantIds());
      for (const p of o.shape.plants) if (fired.has(p.id)) {
        plantsFired.add(p.id);
        if (res.findings.some(f => f.family === p.symptom && f.route === normalizeRoute(p.route))) plantsFound.add(p.id);
      }
      // World graph merge (what RemoteWorldGraph sends through the fenced merge route).
      const batch = worldMergeBatchSchema.parse({platform: 'gym', buildFamily: input.campaign.buildFamily, buildId: String(input.buildSha256).slice(0, 32),
        cells: [...world.cells].slice(0, 1000).map(([stateId, c]) => ({stateId, route: c.route, untriedActions: c.untriedActions, visits: c.visits}))});
      await mergeWorldBatch(db as unknown as pg.PoolClient, {projectId, platform: 'gym', buildFamily: input.campaign.buildFamily}, batch, job.id);
      const candidates: ReproCandidate[] = res.findings.slice(0, 40).map((f, i) => reproCandidateSchema.parse({
        id: `${job.id.slice(0, 8)}-${i}`, surface: 'mobile', defectClass: f.family, ...(f.route ? {route: f.route} : {}), probeKey: f.signature.slice(0, 300),
        summary: f.message.slice(0, 400), replayYaml: pathToYaml(res.findingPaths?.[f.signature] ?? []).slice(0, 64_000), signal: signalFor(f.family, f.message)}));
      result = {status: 'passed', summary: `sim: ${res.steps} steps, ${res.routes.length} routes, ${res.findings.length} findings`,
        details: {reproCandidates: candidates, reward: {total: res.reward}, steps: res.steps, routes: res.routes.length, cells: res.cells?.explore.length ?? 0, startRoute: startRoute ?? null}};
    } else if (job.engine === 'repro-gate-mobile') {
      const verdicts = [];
      for (const c of input.candidates as ReproCandidate[]) {
        const v = await gymCleanRoomGate(o.shape, {id: c.id, signature: c.probeKey, path: yamlToPath(c.replayYaml ?? '', creds)}, {seed: o.seed, attempts: input.attempts ?? 2});
        verdicts.push({candidateId: v.candidateId, reproduced: v.reproduced, attempts: v.attempts, reason: v.reason});
        // results.ts: a reproduced candidate is a failed assertion and becomes (or recurs as) an incident.
        if (v.reproduced) db.recordIncident({jobId: job.id, projectId, fingerprint: `gym:${o.shape.name}:${c.probeKey}`, title: c.summary, details: {defectClass: c.defectClass, route: c.route}});
      }
      const confirmed = verdicts.filter(v => v.reproduced).length;
      result = {status: confirmed ? 'failed' : 'passed', summary: `sim gate: ${confirmed} of ${verdicts.length} reproduced (0 model calls)`, details: {confirmed, rejected: verdicts.length - confirmed, verdicts}};
    } else if (job.engine === 'diagnose') {
      const diagnoses = (input.incidentIds as string[]).map(id => {
        const inc = db.t.incidents.find(i => i.id === id);
        return {incidentId: id, rootCause: `${inc?.details?.defectClass} on ${inc?.details?.route ?? 'unknown route'} (deterministic; no model)`, modelCalls: 0};
      });
      result = {status: 'passed', summary: `sim diagnosis: ${diagnoses.length} incident(s), 0 model calls`, details: {diagnoses}};
    } else {
      result = {status: 'blocked', summary: `sim: engine ${job.engine} is not simulated`};
    }
    db.completeJob(job.id, result);
    executed.push({engine: job.engine, jobId: job.id, status: result.status, summary: result.summary});
  }

  // --- The only external action: a build is uploaded. Everything after it is automatic. ---------------------------
  const upload = await createJob(q, {projectId, engine: 'apk-import', environment: 'local', maxAttempts: 1,
    input: {uploadId: crypto.randomUUID(), sha256: crypto.createHash('sha256').update(`${o.shape.name}:${o.seed}`).digest('hex'), size: 1024, fileName: 'pilot.apk'}}, 'admin');
  if (!upload.job) throw new Error('sim: the build upload job was denied: ' + JSON.stringify(upload.denied));

  for (let round = 0; round < 500; round++) {
    await settle();
    const queued = db.queuedJobs();
    if (!queued.length) break;
    for (const j of queued) await run(j);
  }
  await settle();
  const tick = await campaignTick(q, {events: bus});
  engine.detach();

  // --- Report ---------------------------------------------------------------------------------------------------
  const campaign = db.t.campaigns[0];
  const slots = db.t.campaign_slots.filter(s => s.campaign_id === campaign?.id).sort((a, b) => a.ordinal - b.ordinal);
  const stages = db.t.campaign_stages.filter(s => s.campaign_id === campaign?.id);
  const candidates: (ReproCandidate & {slotId: string})[] = slots.flatMap(s => ((db.job(s.job_id)?.result?.details?.reproCandidates ?? []) as ReproCandidate[]).map(c => ({...c, slotId: s.id})));
  const gateVerdicts = new Map<string, boolean>(stages.filter(s => s.stage === 'gate').flatMap(s => (s.output?.verdicts ?? []).map((v: any) => [v.candidateId, !!v.reproduced] as [string, boolean])));
  const findings: SlotFinding[] = candidates.map(c => ({id: c.id, defectClass: c.defectClass, route: c.route ?? null, probeKey: c.probeKey, summary: c.summary, confirmed: gateVerdicts.get(c.id) === true}));
  const ranked = rankClusters(clusterFindings(findings));
  const stageTable = slots.map(s => ({ordinal: s.ordinal, device: s.device_id, status: s.status, startRoute: db.job(s.job_id)?.result?.details?.startRoute ?? null,
    regions: (s.partition?.regions ?? []).length, stages: Object.fromEntries(stages.filter(st => st.slot_id === s.id).map(st => [st.stage, st.status]))}));
  const manualSteps = executed.filter(e => e.engine === 'apk-import').length - 1; // the upload is the trigger, not a manual step after it
  const report = {
    meta: {task: 'W10 X2.4 campaign end to end (bar A2)', tier: 'S (simulator)', shape: o.shape.name, seed: o.seed, devices: nDevices, slotMinutes, waves, arm,
      simulated: ['database (SimCoordinatorDb, in memory)', 'workers (SimFleet: lease, gym run, result upload)', 'results.ts incident creation (recordIncident)', 'diagnose engine (deterministic, no model)'],
      real: ['services/campaigns.ts', 'services/job-create.ts (policy, allowlist, grants)', 'services/world-graph.ts (merge, frontier)', 'contracts/campaigns.ts (planner, partition, cluster, rank)',
        'EventBus + attachCampaignEngine', 'gym explore loop and generic checks', 'gym clean-room gate with the locked gateVerdict'],
      wallMs: Math.round(performance.now() - t0)},
    campaign: campaign ? {id: campaign.id, trigger: campaign.trigger, status: campaign.status, reward: campaign.reward, plan: campaign.plan} : null,
    automation: {manualStepsAfterBuildReady: manualSteps, jobsByEngine: countBy(executed.map(e => e.engine)), busEvents: countBy(events.map(e => e.type)),
      recoveryTick: tick},
    slots: stageTable,
    pipeline: {stages: countBy(stages.map(s => `${s.stage}:${s.status}`)), candidates: candidates.length, confirmed: findings.filter(f => f.confirmed).length,
      incidents: db.t.incidents.length, quarantinedReplays: stages.filter(s => s.stage === 'board').reduce((n, s) => n + (s.output?.quarantinedReplays?.length ?? 0), 0),
      diagnoses: stages.filter(s => s.stage === 'diagnosis' && s.status === 'done').reduce((n, s) => n + (s.output?.diagnoses ?? 0), 0)},
    coverage: {routes: routesVisited.size, reachableRoutes: reachable, routeShare: reachable ? routesVisited.size / reachable : 0, worldCells: db.t.world_cells.length,
      simDeviceMinutes: simMs / 60_000, plantsFired: plantsFired.size, plantsFoundE0: plantsFound.size,
      duplicateCellShare: duplicateVisitShare(devices.map(d => perDeviceCells.get(d)!)),
      duplicateCellShareByWave: [...new Set(cellLog.map(c => c.wave))].sort().map(w => duplicateVisitShare(cellLog.filter(c => c.wave === w).map(c => c.cells))),
      distinctExploreCells: new Set(cellLog.flatMap(c => c.cells)).size, fenceReturns: cellLog.reduce((n, c) => n + c.fenceReturns, 0)},
    cellLog,
    ranked: ranked.map(r => ({rank: r.rank, score: r.score, defectClass: r.defectClass, route: r.route, members: r.members.length, confirmed: r.confirmed, severity: r.severity, summary: r.summary})),
    sqlStatements: Object.fromEntries(db.statements),
  };
  if (o.outDir) writeReport(o.outDir, report);
  return report;
}

const countBy = (xs: string[]) => xs.reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {});

function writeReport(dir: string, r: any) {
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'coverage.json'), JSON.stringify({meta: r.meta, campaign: r.campaign, automation: r.automation, coverage: r.coverage, pipeline: r.pipeline, slots: r.slots}, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'findings-ranked.json'), JSON.stringify(r.ranked, null, 2) + '\n');
  const lines = [
    `# Campaign end to end — ${r.meta.shape}, seed ${r.meta.seed} (Tier S)`, '',
    `Campaign ${r.campaign?.status} (trigger ${r.campaign?.trigger}); manual steps after build ready: ${r.automation.manualStepsAfterBuildReady}.`,
    `Jobs: ${Object.entries(r.automation.jobsByEngine).map(([k, v]) => `${k} ${v}`).join(', ')}.`,
    `Coverage: ${r.coverage.routes}/${r.coverage.reachableRoutes} routes (${(100 * r.coverage.routeShare).toFixed(1)}%), ${r.coverage.worldCells} world cells, duplicate cell share ${(100 * r.coverage.duplicateCellShare).toFixed(1)}%.`,
    `Pipeline: ${r.pipeline.candidates} candidates, ${r.pipeline.confirmed} confirmed by the gate, ${r.pipeline.incidents} incidents, ${r.pipeline.quarantinedReplays} quarantined replays, ${r.pipeline.diagnoses} diagnoses.`, '',
    '| Rank | Score | Class | Route | Members | Confirmed |', '|---|---|---|---|---|---|',
    ...r.ranked.slice(0, 20).map((x: any) => `| ${x.rank} | ${x.score} | ${x.defectClass} | ${x.route} | ${x.members} | ${x.confirmed} |`), '',
    `Simulated: ${r.meta.simulated.join('; ')}.`, `Real code: ${r.meta.real.join('; ')}.`,
  ];
  fs.writeFileSync(path.join(dir, 'report.md'), lines.join('\n') + '\n');
}

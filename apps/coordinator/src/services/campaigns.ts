import crypto from 'node:crypto';
import type pg from 'pg';
import {
  CAMPAIGN_STAGES, STAGE_KIND, campaignEventAction, authRoutePrefixesOf, catalogFrontier, explorableFrontier, featureMapRoutes, partitionStartRoute, routeInRegion, stickyPartIndex, campaignSpecSchema, campaignStatusFromSlots, campaignTriggerKey, clusterFindings, dispatchAllowed, gateEngineFor,
  gateLeases, isTerminalJob, nightlyDue, partitionFrontier, partitionIndexFor, planSlots, rankClusters, slotLeases, slotStatusFromJob,
  type CampaignSpec, type CampaignStage, type CampaignTrigger, type SlotFinding,
} from '../../../../packages/contracts/src/campaigns.ts';
import {isLoopbackKind} from '../../../../packages/contracts/src/environment.ts';
import {reproCandidateSchema, type ReproCandidate} from '../../../../packages/contracts/src/reproducer.ts';
import {buildFamilyOf} from '../../../../packages/contracts/src/world-graph.ts';
import {setting} from '../db/settings.ts';
import {audit} from './audit.ts';
import type {BusEvent, EventBus} from './event-bus.ts';
import {createJob} from './job-create.ts';
import {worldFrontier} from './world-graph.ts';

/**
 * W10 X2.4 campaign engine (coordinator side). Builds on the EventBus (job state changes arrive as `job.updated`) and
 * the scheduler's patterns (advisory locks, idempotency keys, `createJob` as the single creation path, audit).
 *
 *  - Triggers: build ready (a passed `flutter-build` / `apk-import` job, for policies with `build-ready`), nightly
 *    (`campaignTick`, once per policy per UTC day from its hour) and manual (route `POST /api/v1/campaigns`).
 *  - A campaign is a budgeted series of slots of at most 30 minutes on one device each; every device runs one slot at
 *    a time and starts from a different part of the world-graph frontier.
 *  - Each slot's end creates its pipeline: gate (clean-room `repro-gate[-mobile]` job) → cluster → rank → board
 *    (deterministic, in the coordinator) → diagnosis (`diagnose` job over the incidents the gate confirmed).
 *    Generated replays stay quarantined: the board only lists them, nothing is promoted.
 *  - Leases: slots declare the lane lease `fixture:<project>:<environment>` shared; a gate whose environment restores
 *    fixture data declares it exclusive (existing M9 lease API in `routes/workers.ts` / `services/leases.ts`), and no
 *    new slot is dispatched while such a gate waits, so the restore never runs under a live slot and is not starved.
 *  - Synthetic lanes only: the environment must be of kind `local`.
 *  - Off unless `settings.campaigns.enabled` (the engine's event handlers and tick are no-ops otherwise).
 */
type Q = pg.Pool | pg.PoolClient;
const LOCK = 79183645;

export class CampaignError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); }
}

const uuid = () => crypto.randomUUID();

async function environmentOf(db: Q, projectId: string, name: string) {
  const env = (await db.query('SELECT e.id, e.name, e.kind, e.config, p.name AS project_name FROM environments e JOIN projects p ON p.id=e.project_id WHERE e.project_id=$1 AND e.name=$2', [projectId, name])).rows[0];
  if (!env) throw new CampaignError(`Unknown environment ${name}`);
  if (!isLoopbackKind(env.kind)) throw new CampaignError(`Campaigns run on synthetic lanes only (environment kind local or qa); ${name} is ${env.kind}`, 403);
  return env as {id: string; name: string; kind: string; config: any; project_name: string};
}

/** Latest passed debug/uploaded build of the project (same rule as the scheduler's `buildJobId: "latest"`). */
async function latestBuild(db: Q, projectId: string) {
  const r = (await db.query("SELECT id, result->'details'->>'sha256' AS sha FROM jobs WHERE project_id=$1 AND engine IN ('flutter-build','apk-import') AND status='passed' AND result->'details'->>'sha256' IS NOT NULL AND COALESCE(result->'details'->>'mode','debug') IN ('debug','uploaded') ORDER BY created_at DESC LIMIT 1", [projectId])).rows[0];
  return r ? {buildJobId: r.id as string, buildSha256: r.sha as string} : undefined;
}

/** Connected devices holding a grant for the package (emulators only TestingAgent-owned ta-* AVDs). */
async function availableDevices(db: Q, packageName: string, kind: CampaignSpec['deviceKind'], n: number) {
  return (await db.query(
    `SELECT d.id FROM devices d JOIN device_package_grants g ON g.device_id=d.id AND g.package_name=$1
     WHERE d.info->>'status'='connected' AND d.last_seen > now() - interval '60 seconds' AND ($2='any' OR d.kind=$2)
       AND (d.kind <> 'emulator' OR d.avd_name LIKE 'ta-%')
     ORDER BY d.kind='physical' DESC, d.id LIMIT $3`, [packageName, kind, n])).rows.map(r => r.id as string);
}

export type CreateCampaign = {
  projectId: string; trigger: CampaignTrigger; triggerKey: string; spec: unknown; policyId?: string | null;
  build?: {buildJobId: string; buildSha256: string};
};

export async function createCampaign(db: Q, req: CreateCampaign, actor: string, events?: EventBus) {
  const spec = campaignSpecSchema.parse(req.spec);
  const env = await environmentOf(db, req.projectId, spec.environment);
  const build = req.build ?? await latestBuild(db, req.projectId);
  const devices = spec.devices ?? await availableDevices(db, spec.packageName, spec.deviceKind, spec.maxDevices);
  const slots = planSlots(spec, devices);
  const blockedReason = !build ? 'no passed build of the project yet' : !devices.length ? `no connected ${spec.deviceKind} device with a grant for ${spec.packageName}` : undefined;
  const id = uuid();
  const buildFamily = buildFamilyOf({platform: spec.platform, packageName: spec.packageName});
  const plan = {devices, slots: slots.length, slotMinutes: spec.slotMinutes, plannedMinutes: slots.reduce((n, s) => n + s.minutes, 0), lane: slotLeases(env.project_name, env.name)[0].name};
  const inserted = await db.query(
    `INSERT INTO campaigns(id,project_id,environment_id,policy_id,trigger,trigger_key,platform,build_family,build_job_id,build_sha256,arm,budget_device_minutes,slot_minutes,spec,plan,status,reason,created_by)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT(project_id,trigger_key) DO NOTHING RETURNING *`,
    [id, req.projectId, env.id, req.policyId ?? null, req.trigger, req.triggerKey.slice(0, 200), spec.platform, buildFamily, build?.buildJobId ?? null, build?.buildSha256 ?? null, spec.arm,
      spec.budgetDeviceMinutes, spec.slotMinutes, spec, plan, blockedReason ? 'blocked' : 'planned', blockedReason ?? null, actor]);
  if (!inserted.rowCount) {
    return {campaign: (await db.query('SELECT * FROM campaigns WHERE project_id=$1 AND trigger_key=$2', [req.projectId, req.triggerKey.slice(0, 200)])).rows[0], deduplicated: true};
  }
  if (!blockedReason)
    for (const s of slots)
      await db.query("INSERT INTO campaign_slots(id,campaign_id,ordinal,device_id,minutes,arm,partition,status) VALUES($1,$2,$3,$4,$5,$6,$7,'planned')",
        [uuid(), id, s.ordinal, s.deviceId, s.minutes, spec.arm, {wave: s.wave, deviceIndex: s.deviceIndex, seed: s.seed}]);
  await audit(db, actor, 'campaign.created', id, {trigger: req.trigger, slots: slots.length, devices: devices.length, blocked: blockedReason ?? null});
  events?.publish('campaign.updated', {id, projectId: req.projectId, status: blockedReason ? 'blocked' : 'planned'});
  if (!blockedReason) await dispatchCampaign(db, id, events);
  return {campaign: (await db.query('SELECT * FROM campaigns WHERE id=$1', [id])).rows[0], deduplicated: false};
}

/** Start the next planned slot on every device that has none running (unless a restoring gate is draining slots). */
export async function dispatchCampaign(db: Q, campaignId: string, events?: EventBus) {
  const c = (await db.query("SELECT c.*, e.name AS env_name, p.name AS project_name, p.config AS project_config FROM campaigns c JOIN environments e ON e.id=c.environment_id JOIN projects p ON p.id=c.project_id WHERE c.id=$1", [campaignId])).rows[0];
  if (!c || !['planned', 'running'].includes(c.status)) return {dispatched: 0};
  const stages = (await db.query("SELECT stage, status, COALESCE((output->>'restores')::boolean,false) AS restores FROM campaign_stages WHERE campaign_id=$1", [campaignId])).rows;
  if (!dispatchAllowed(stages)) return {dispatched: 0, waiting: 'restoring gate'};
  const spec = campaignSpecSchema.parse(c.spec);
  const slots = (await db.query('SELECT * FROM campaign_slots WHERE campaign_id=$1 ORDER BY ordinal', [campaignId])).rows;
  const busy = new Set(slots.filter(s => s.status === 'enqueued').map(s => s.device_id));
  const devices = [...new Set(slots.map(s => s.device_id))];
  const auth = authRoutePrefixesOf(c.project_config);
  const known = explorableFrontier(await worldFrontier(db, {projectId: c.project_id, platform: c.platform, buildFamily: c.build_family}, 400), auth);
  // A family the map does not know yet (first wave on a new app): seed the frontier from the project's Feature Map, so
  // the first wave's devices do not all start on the same home screen.
  const frontier = known.length ? known : explorableFrontier(catalogFrontier(featureMapRoutes(c.project_config)), auth);
  const parts = partitionFrontier(frontier, devices.length);
  let dispatched = 0;
  for (const device of devices) {
    if (busy.has(device)) continue;
    const slot = slots.find(s => s.device_id === device && s.status === 'planned');
    if (!slot) continue;
    const rotation = partitionIndexFor({deviceIndex: slot.partition.deviceIndex ?? 0, wave: slot.partition.wave ?? 0}, parts.length);
    // X5.4 sticky assignment: continue the regions of this device's previous slot of the campaign.
    const previous = slots.filter(s => s.device_id === device && s.ordinal < slot.ordinal && s.status !== 'planned').sort((a, b) => b.ordinal - a.ordinal)[0];
    const part = parts[spec.assignment === 'sticky' ? stickyPartIndex(parts, previous?.partition, rotation) : rotation];
    // Sticky: keep the device's previous start route while it still lies in the chosen part.
    const prevStart: string | null = previous?.partition?.startRoute ?? null;
    const startRoute = spec.assignment === 'sticky' && prevStart && part.regions.some(r => routeInRegion(prevStart, r)) ? prevStart : partitionStartRoute(part) ?? null;
    const partition = {...slot.partition, regions: part.regions, routes: part.routes.slice(0, 60), stateIds: part.stateIds.slice(0, 200), startRoute};
    const input = {
      ...spec.input, buildJobId: c.build_job_id, buildSha256: c.build_sha256, maxMinutes: slot.minutes, seed: slot.partition.seed ?? spec.seed + slot.ordinal,
      campaign: {campaignId, slotId: slot.id, ordinal: slot.ordinal, arm: c.arm, buildFamily: c.build_family,
        frontier: {regions: partition.regions, routes: partition.routes, stateIds: partition.stateIds, startRoute: partition.startRoute, seeded: !known.length}},
      resourceLeases: slotLeases(c.project_name, c.env_name),
    };
    try {
      const r = await createJob(db, {projectId: c.project_id, engine: spec.engine, environment: c.env_name, deviceId: device, packageName: spec.packageName, input,
        maxAttempts: 1, idempotencyKey: `campaign-slot:${slot.id}`}, 'campaigns');
      if (r.denied || !r.job) {
        await db.query("UPDATE campaign_slots SET status='blocked',reason=$2,partition=$3,finished_at=now() WHERE id=$1", [slot.id, `policy denied: ${r.denied?.code ?? 'unknown'}`, partition]);
        continue;
      }
      await db.query("UPDATE campaign_slots SET status='enqueued',job_id=$2,partition=$3,started_at=now() WHERE id=$1", [slot.id, r.job.id, partition]);
      dispatched++;
    } catch (e: any) {
      await db.query("UPDATE campaign_slots SET status='blocked',reason=$2,finished_at=now() WHERE id=$1", [slot.id, String(e?.message ?? e).slice(0, 300)]);
    }
  }
  if (c.status === 'planned') await db.query("UPDATE campaigns SET status='running',updated_at=now() WHERE id=$1", [campaignId]);
  if (dispatched) events?.publish('campaign.updated', {id: campaignId, projectId: c.project_id, status: 'running', dispatched});
  return {dispatched};
}

/** Repro candidates a slot reported (`result.details.reproCandidates`), validated; invalid entries are dropped. */
function slotCandidates(result: any): ReproCandidate[] {
  const raw = Array.isArray(result?.details?.reproCandidates) ? result.details.reproCandidates.slice(0, 40) : [];
  return raw.map((c: unknown) => reproCandidateSchema.safeParse(c)).filter((p: any) => p.success).map((p: any) => p.data);
}

async function stageEvent(db: Q, slot: any, stage: CampaignStage, status: string, extra: Record<string, unknown> = {}, events?: EventBus) {
  if (slot.job_id) await db.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'campaign_stage',$2)", [slot.job_id, {campaignId: slot.campaign_id, slotId: slot.id, stage, status, ...extra}]);
  events?.publish('campaign.stage', {campaignId: slot.campaign_id, slotId: slot.id, stage, status});
}

/** A slot's job ended: close the slot, create its pipeline, advance it, dispatch the device's next slot. */
export async function onSlotJobFinished(db: Q, job: any, events?: EventBus) {
  const slot = (await db.query("SELECT * FROM campaign_slots WHERE job_id=$1 AND status='enqueued'", [job.id])).rows[0];
  if (!slot) return false;
  const status = slotStatusFromJob(job.status);
  if (!status) return false;
  const reward = typeof job.result?.details?.reward?.total === 'number' ? job.result.details.reward.total : null;
  await db.query('UPDATE campaign_slots SET status=$2,reward=$3,reason=$4,finished_at=now() WHERE id=$1', [slot.id, status, reward, status === 'blocked' ? String(job.result?.summary ?? job.status).slice(0, 300) : null]);
  for (const stage of CAMPAIGN_STAGES)
    await db.query("INSERT INTO campaign_stages(id,campaign_id,slot_id,stage,status) VALUES($1,$2,$3,$4,'waiting') ON CONFLICT(slot_id,stage) DO NOTHING", [uuid(), slot.campaign_id, slot.id, stage]);
  await advancePipeline(db, slot.id, events);
  await dispatchCampaign(db, slot.campaign_id, events);
  await settleCampaign(db, slot.campaign_id, events);
  return true;
}

/** A pipeline job (gate or diagnosis) ended: record it and continue that slot's pipeline. */
export async function onStageJobFinished(db: Q, job: any, events?: EventBus) {
  const st = (await db.query("SELECT * FROM campaign_stages WHERE job_id=$1 AND status IN ('queued','running')", [job.id])).rows[0];
  if (!st) return false;
  const ok = job.status === 'passed' || job.status === 'failed';
  const details = job.result?.details ?? {};
  const output = st.stage === 'gate'
    ? {...(st.output ?? {}), confirmed: details.confirmed ?? 0, rejected: details.rejected ?? 0, verdicts: (details.verdicts ?? []).slice(0, 40).map((v: any) => ({candidateId: v.candidateId, reproduced: !!v.reproduced, attempts: v.attempts, reason: String(v.reason ?? '').slice(0, 200)}))}
    : {...(st.output ?? {}), diagnoses: Array.isArray(details.diagnoses) ? details.diagnoses.length : 0, summary: String(job.result?.summary ?? '').slice(0, 300)};
  await db.query('UPDATE campaign_stages SET status=$2,output=$3,reason=$4,updated_at=now() WHERE id=$1', [st.id, ok ? 'done' : 'blocked', output, ok ? null : `job ${job.status}`]);
  const slot = (await db.query('SELECT * FROM campaign_slots WHERE id=$1', [st.slot_id])).rows[0];
  await stageEvent(db, slot, st.stage, ok ? 'done' : 'blocked', {jobId: job.id}, events);
  await advancePipeline(db, st.slot_id, events);
  await dispatchCampaign(db, st.campaign_id, events);
  await settleCampaign(db, st.campaign_id, events);
  return true;
}

/** Run the slot's pipeline as far as it can go without waiting on a job. */
export async function advancePipeline(db: Q, slotId: string, events?: EventBus) {
  const slot = (await db.query('SELECT s.*, c.project_id, c.platform, c.spec, e.name AS env_name, e.config AS env_config, p.name AS project_name FROM campaign_slots s JOIN campaigns c ON c.id=s.campaign_id JOIN environments e ON e.id=c.environment_id JOIN projects p ON p.id=c.project_id WHERE s.id=$1', [slotId])).rows[0];
  if (!slot) return;
  const spec = campaignSpecSchema.parse(slot.spec);
  for (let guard = 0; guard < CAMPAIGN_STAGES.length; guard++) {
    const stages = (await db.query('SELECT * FROM campaign_stages WHERE slot_id=$1', [slotId])).rows;
    const byStage = new Map(stages.map(s => [s.stage as CampaignStage, s]));
    const current = CAMPAIGN_STAGES.map(s => byStage.get(s)).find(s => s && !['done', 'skipped', 'blocked'].includes(s.status));
    if (!current || current.status !== 'waiting') return;
    const set = async (status: string, output: unknown, reason: string | null = null, jobId: string | null = null) => {
      await db.query('UPDATE campaign_stages SET status=$2,output=$3,reason=$4,job_id=COALESCE($5,job_id),updated_at=now() WHERE id=$1', [current.id, status, output, reason, jobId]);
      await stageEvent(db, slot, current.stage, status, jobId ? {jobId} : {}, events);
    };
    const slotJob = slot.job_id ? (await db.query('SELECT id, status, result FROM jobs WHERE id=$1', [slot.job_id])).rows[0] : undefined;
    const candidates = slotCandidates(slotJob?.result);
    const gate = byStage.get('gate');
    if (current.stage === 'gate') {
      if (!candidates.length) { await set('skipped', {candidates: 0}, 'no repro candidates from the slot'); continue; }
      const restores = !!slot.env_config?.fixtures?.restore;
      const engine = gateEngineFor(slot.platform);
      try {
        const r = await createJob(db, {projectId: slot.project_id, engine, environment: slot.env_name, ...(engine === 'repro-gate-mobile' ? {deviceId: slot.device_id, packageName: spec.packageName} : {}),
          input: {candidates, attempts: 2, resourceLeases: gateLeases(slot.project_name, slot.env_name, restores), campaign: {campaignId: slot.campaign_id, slotId, stage: 'gate'}},
          maxAttempts: 1, idempotencyKey: `campaign-gate:${slotId}`}, 'campaigns');
        if (r.denied || !r.job) await set('blocked', {candidates: candidates.length, restores}, `gate denied: ${r.denied?.code ?? 'unknown'}`);
        else await set('running', {candidates: candidates.length, restores}, null, r.job.id);
      } catch (e: any) {
        await set('blocked', {candidates: candidates.length, restores}, String(e?.message ?? e).slice(0, 300));
      }
      continue;
    }
    if (current.stage === 'cluster') {
      const verdicts = new Map<string, boolean>((gate?.output?.verdicts ?? []).map((v: any) => [v.candidateId, !!v.reproduced]));
      const findings: SlotFinding[] = candidates.map(c => ({id: c.id, defectClass: c.defectClass, route: c.route ?? null, probeKey: c.probeKey, summary: c.summary, confirmed: verdicts.get(c.id) === true}));
      await set('done', {clusters: clusterFindings(findings)});
      continue;
    }
    if (current.stage === 'rank') {
      await set('done', {ranked: rankClusters(byStage.get('cluster')?.output?.clusters ?? [])});
      continue;
    }
    if (current.stage === 'board') {
      // Confirmed findings already reached the incident board through the gate job's failed assertions (results.ts).
      const incidents = gate?.job_id ? (await db.query('SELECT id FROM incidents WHERE job_id=$1 ORDER BY created_at LIMIT 20', [gate.job_id])).rows.map(r => r.id) : [];
      const quarantined = candidates.filter(c => c.replayYaml).map(c => ({candidateId: c.id, quarantined: true}));
      await set('done', {incidentIds: incidents, ranked: (byStage.get('rank')?.output?.ranked ?? []).slice(0, 20).map((r: any) => ({key: r.key, rank: r.rank, score: r.score, confirmed: r.confirmed})), quarantinedReplays: quarantined});
      continue;
    }
    if (current.stage === 'diagnosis') {
      const incidentIds: string[] = byStage.get('board')?.output?.incidentIds ?? [];
      if (!spec.diagnose || !incidentIds.length) { await set('skipped', {incidentIds}, !spec.diagnose ? 'diagnosis off for this campaign' : 'no confirmed incident'); continue; }
      try {
        const r = await createJob(db, {projectId: slot.project_id, engine: 'diagnose', environment: slot.env_name, input: {incidentIds: incidentIds.slice(0, 5), campaign: {campaignId: slot.campaign_id, slotId, stage: 'diagnosis'}},
          maxAttempts: 1, idempotencyKey: `campaign-diagnose:${slotId}`}, 'campaigns');
        if (r.denied || !r.job) await set('blocked', {incidentIds}, `diagnosis denied: ${r.denied?.code ?? 'unknown'}`);
        else await set('running', {incidentIds}, null, r.job.id);
      } catch (e: any) {
        await set('blocked', {incidentIds}, String(e?.message ?? e).slice(0, 300));
      }
      continue;
    }
    if (STAGE_KIND[current.stage as CampaignStage] === undefined) return;
  }
}

/** Close the campaign once every slot and every pipeline stage is terminal. */
export async function settleCampaign(db: Q, campaignId: string, events?: EventBus) {
  const slots = (await db.query('SELECT status, reward FROM campaign_slots WHERE campaign_id=$1', [campaignId])).rows;
  const open = Number((await db.query("SELECT count(*) AS n FROM campaign_stages WHERE campaign_id=$1 AND status IN ('waiting','queued','running')", [campaignId])).rows[0].n);
  const status = campaignStatusFromSlots(slots, open);
  if (status === 'running') return status;
  const rewards = slots.map(s => s.reward).filter((r): r is number => typeof r === 'number');
  const r = await db.query("UPDATE campaigns SET status=$2,reward=$3,finished_at=now(),updated_at=now() WHERE id=$1 AND status IN ('planned','running') RETURNING project_id", [campaignId, status, rewards.length ? rewards.reduce((a, b) => a + b, 0) : null]);
  if (r.rowCount) events?.publish('campaign.updated', {id: campaignId, projectId: r.rows[0].project_id, status});
  return status;
}

/** Route one finished job to the campaign that owns it (slot or stage); returns whether it belonged to one. */
export async function onJobFinished(db: Q, jobId: string, events?: EventBus) {
  const job = (await db.query('SELECT id, status, result, engine FROM jobs WHERE id=$1', [jobId])).rows[0];
  if (!job || !isTerminalJob(job.status)) return false;
  return (await onSlotJobFinished(db, job, events)) || (await onStageJobFinished(db, job, events));
}

/** A new build: campaigns for every enabled policy of the project with the `build-ready` trigger. */
export async function onBuildReady(db: Q, jobId: string, events?: EventBus) {
  const job = (await db.query("SELECT id, project_id, engine, status, result->'details'->>'sha256' AS sha FROM jobs WHERE id=$1", [jobId])).rows[0];
  if (!job || job.status !== 'passed' || !/^[a-f0-9]{64}$/.test(job.sha ?? '')) return [];
  const policies = (await db.query("SELECT * FROM campaign_policies WHERE project_id=$1 AND enabled AND 'build-ready'=ANY(triggers)", [job.project_id])).rows;
  const out = [];
  for (const p of policies) {
    try {
      out.push(await createCampaign(db, {projectId: job.project_id, policyId: p.id, trigger: 'build-ready', triggerKey: campaignTriggerKey('build-ready', {policyId: p.id, buildJobId: job.id}),
        spec: p.spec, build: {buildJobId: job.id, buildSha256: job.sha}}, 'campaigns', events));
    } catch (e: any) {
      await audit(db, 'campaigns', 'campaign.trigger-failed', p.name, {trigger: 'build-ready', error: String(e?.message ?? e).slice(0, 200)});
    }
  }
  return out;
}

export type CampaignTickResult = {ran: boolean; nightly: number; resumed: number};

/**
 * Periodic tick under an advisory lock: nightly campaigns (one per policy per UTC day), and recovery of slots/stages
 * whose job ended while no bus event was delivered (LISTEN reconnect, coordinator restart).
 */
export async function campaignTick(pool: pg.Pool, opts: {now?: Date; events?: EventBus; force?: boolean} = {}): Promise<CampaignTickResult> {
  const result: CampaignTickResult = {ran: false, nightly: 0, resumed: 0};
  const c = await pool.connect();
  try {
    if (!(await c.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK])).rows[0].ok) return result;
    try {
      if (!opts.force && (await setting('campaigns', c))?.enabled !== true) return result;
      result.ran = true;
      const now = opts.now ?? new Date();
      for (const p of (await c.query("SELECT * FROM campaign_policies WHERE enabled AND 'nightly'=ANY(triggers)")).rows) {
        const day = nightlyDue(p.nightly_hour_utc, now);
        if (!day) continue;
        const key = campaignTriggerKey('nightly', {policyId: p.id, day});
        if ((await c.query('SELECT 1 FROM campaigns WHERE project_id=$1 AND trigger_key=$2', [p.project_id, key])).rowCount) continue;
        try {
          const r = await createCampaign(c, {projectId: p.project_id, policyId: p.id, trigger: 'nightly', triggerKey: key, spec: p.spec}, 'campaigns', opts.events);
          if (!r.deduplicated) result.nightly++;
        } catch (e: any) {
          await audit(c, 'campaigns', 'campaign.trigger-failed', p.name, {trigger: 'nightly', error: String(e?.message ?? e).slice(0, 200)});
        }
      }
      const missed = (await c.query(
        `SELECT j.id FROM campaign_slots s JOIN jobs j ON j.id=s.job_id WHERE s.status='enqueued' AND j.status IN ('passed','failed','blocked','cancelled','interrupted')
         UNION SELECT j.id FROM campaign_stages st JOIN jobs j ON j.id=st.job_id WHERE st.status IN ('queued','running') AND j.status IN ('passed','failed','blocked','cancelled','interrupted')
         LIMIT 50`)).rows;
      for (const m of missed) if (await onJobFinished(c, m.id, opts.events)) result.resumed++;
      for (const open of (await c.query("SELECT id FROM campaigns WHERE status IN ('planned','running')")).rows) await dispatchCampaign(c, open.id, opts.events);
    } finally {
      await c.query('SELECT pg_advisory_unlock($1)', [LOCK]);
    }
  } finally {
    c.release();
  }
  return result;
}

/**
 * Wire the engine to the bus: `job.updated` terminal events go to the handlers (pure routing in
 * `campaignEventAction`). Handlers run one at a time, in arrival order; a failing handler is logged, never thrown.
 */
export function attachCampaignEngine(events: Pick<EventBus, 'on' | 'off'>, handlers: {buildReady: (jobId: string) => Promise<unknown>; jobFinished: (jobId: string) => Promise<unknown>}, log: (m: string) => void = () => {}) {
  let chain: Promise<unknown> = Promise.resolve();
  const onEvent = (e: BusEvent) => {
    const a = campaignEventAction(e);
    if (!a) return;
    chain = chain.then(() => (a.action === 'build-ready' ? handlers.buildReady(a.jobId) : handlers.jobFinished(a.jobId)))
      .catch(err => log(`campaign ${a.action} ${a.jobId} failed: ${String(err?.message ?? err).slice(0, 200)}`));
  };
  events.on('event', onEvent);
  return {detach: () => events.off('event', onEvent), idle: () => chain};
}

/** Start the campaign engine on a coordinator (off unless `settings.campaigns.enabled`). */
export function startCampaignEngine(pool: pg.Pool, events: EventBus | undefined, log: (m: string) => void, intervalMs = Number(process.env.CAMPAIGN_TICK_MS || 60_000)) {
  let enabledAt = 0, enabled = false;
  const isEnabled = async () => {
    if (Date.now() - enabledAt > 30_000) { enabled = (await setting('campaigns', pool).catch(() => undefined))?.enabled === true; enabledAt = Date.now(); }
    return enabled;
  };
  const wiring = events ? attachCampaignEngine(events, {
    buildReady: async id => { if (await isEnabled()) await onBuildReady(pool, id, events); },
    jobFinished: async id => { if (await isEnabled()) await onJobFinished(pool, id, events); },
  }, log) : undefined;
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const r = await campaignTick(pool, {events});
      if (r.nightly || r.resumed) log(`campaign tick: ${r.nightly} nightly campaign(s), ${r.resumed} recovered job end(s)`);
    } catch (e) {
      log('campaign tick failed: ' + String((e as Error).message).slice(0, 200));
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
  return () => { clearInterval(timer); wiring?.detach(); };
}

import {z} from 'zod';
import {worldPlatformSchema} from './world-graph.ts';

/**
 * W10 X2.4 campaign engine — pure planning (the coordinator service `apps/coordinator/src/services/campaigns.ts`
 * persists and dispatches it).
 *
 * A campaign is a budgeted series of slots (at most 30 minutes, one device each) across devices, started by a new
 * build, the nightly cadence or a manual request. Each device starts its slots from a different part of the map
 * (frontier partitioning), so explorers do not keep visiting the same cells. Each slot's end runs the pipeline
 * clean-room gate → cluster → rank → board → diagnosis. Gate replays that restore lane data take the lane's exclusive
 * `fixture:<project>:<environment>` lease, while slots hold it shared, so a restore never runs under a live slot.
 */

export const CAMPAIGN_TRIGGERS = ['build-ready', 'nightly', 'manual'] as const;
export type CampaignTrigger = (typeof CAMPAIGN_TRIGGERS)[number];
export const CAMPAIGN_STAGES = ['gate', 'cluster', 'rank', 'board', 'diagnosis'] as const;
export type CampaignStage = (typeof CAMPAIGN_STAGES)[number];
export const STAGE_KIND: Record<CampaignStage, 'job' | 'internal'> = {gate: 'job', cluster: 'internal', rank: 'internal', board: 'internal', diagnosis: 'job'};
export const MAX_SLOT_MINUTES = 30;
/** Engines a campaign slot may run (device exploration; synthetic lanes only). */
export const CAMPAIGN_SLOT_ENGINES = ['mobile-explore'] as const;

export const campaignSpecSchema = z.object({
  environment: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  platform: worldPlatformSchema.default('android'),
  packageName: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)+$/),
  engine: z.enum(CAMPAIGN_SLOT_ENGINES).default('mobile-explore'),
  budgetDeviceMinutes: z.number().int().min(1).max(1440),
  slotMinutes: z.number().int().min(1).max(MAX_SLOT_MINUTES).default(MAX_SLOT_MINUTES),
  /** Explicit device ids; otherwise connected devices holding a grant for the package are picked. */
  devices: z.array(z.string().min(1).max(120)).min(1).max(16).optional(),
  maxDevices: z.number().int().min(1).max(16).default(3),
  deviceKind: z.enum(['physical', 'emulator', 'any']).default('any'),
  arm: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).default('w10'),
  seed: z.number().int().default(20261129),
  /** Extra engine input for every slot (strategy, persona...); the planner owns duration, seed, build and leases. */
  input: z.record(z.string(), z.unknown()).default({}),
  diagnose: z.boolean().default(true),
}).strict();
export type CampaignSpec = z.infer<typeof campaignSpecSchema>;

export const campaignPolicySchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,59}$/),
  enabled: z.boolean().default(true),
  triggers: z.array(z.enum(CAMPAIGN_TRIGGERS)).min(1).max(3),
  nightlyHourUtc: z.number().int().min(0).max(23).optional(),
  spec: campaignSpecSchema,
}).strict().refine(p => !p.triggers.includes('nightly') || p.nightlyHourUtc !== undefined, {message: 'nightly trigger needs nightlyHourUtc'});
export type CampaignPolicy = z.infer<typeof campaignPolicySchema>;

// ---------------------------------------------------------------------------------------------------------------
// Slots.
// ---------------------------------------------------------------------------------------------------------------

export type PlannedSlot = {ordinal: number; deviceId: string; minutes: number; wave: number; deviceIndex: number; seed: number};

/**
 * Split a device-minute budget into slots of at most `slotMinutes`, round-robin over the devices (one wave = one slot
 * per device). The sum of slot minutes never exceeds the budget.
 */
export function planSlots(spec: Pick<CampaignSpec, 'budgetDeviceMinutes' | 'slotMinutes' | 'seed'>, devices: string[]): PlannedSlot[] {
  if (!devices.length) return [];
  const per = Math.min(MAX_SLOT_MINUTES, Math.max(1, spec.slotMinutes));
  const full = Math.floor(spec.budgetDeviceMinutes / per), rest = spec.budgetDeviceMinutes - full * per;
  const minutes = [...Array(full).fill(per), ...(rest > 0 ? [rest] : [])];
  return minutes.map((m, ordinal) => ({ordinal, deviceId: devices[ordinal % devices.length], deviceIndex: ordinal % devices.length, wave: Math.floor(ordinal / devices.length),
    minutes: m, seed: spec.seed + ordinal}));
}

// ---------------------------------------------------------------------------------------------------------------
// Frontier partitioning (bar M5: at most 25% duplicate cell visits across explorers).
// ---------------------------------------------------------------------------------------------------------------

export type FrontierCellLite = {stateId: string; route: string | null; untriedActions: number; stale: boolean};
export type FrontierPartition = {regions: string[]; stateIds: string[]; routes: string[]; weight: number};

/** Map region of a route: the feature area when given, else its first path segment (`/feed/post/:id` → `feed`). */
export function regionOf(route: string | null, featureOf?: (route: string) => string | undefined): string {
  if (!route) return 'unknown';
  return featureOf?.(route) ?? (route.split('?')[0].split('/').filter(Boolean)[0] ?? 'root');
}

const weightOf = (c: FrontierCellLite) => 1 + c.untriedActions + (c.stale ? 3 : 0);

/**
 * Partition the frontier into `k` disjoint parts by map region, balanced by weight (longest-processing-time first).
 * With fewer regions than devices the heaviest region is split by its second path segment, then by cell.
 */
export function partitionFrontier(cells: FrontierCellLite[], k: number, featureOf?: (route: string) => string | undefined): FrontierPartition[] {
  const parts: FrontierPartition[] = Array.from({length: Math.max(1, k)}, () => ({regions: [], stateIds: [], routes: [], weight: 0}));
  if (!cells.length) return parts;
  type Group = {key: string; cells: FrontierCellLite[]; weight: number};
  const groups = new Map<string, Group>();
  for (const c of cells) {
    const key = regionOf(c.route, featureOf);
    const g = groups.get(key) ?? {key, cells: [], weight: 0};
    g.cells.push(c);
    g.weight += weightOf(c);
    groups.set(key, g);
  }
  let list = [...groups.values()];
  const split = (g: Group): Group[] => {
    const sub = new Map<string, Group>();
    for (const c of g.cells) {
      const seg = (c.route ?? '').split('?')[0].split('/').filter(Boolean)[1] ?? '';
      const key = `${g.key}/${seg}`;
      const s = sub.get(key) ?? {key, cells: [], weight: 0};
      s.cells.push(c);
      s.weight += weightOf(c);
      sub.set(key, s);
    }
    if (sub.size > 1) return [...sub.values()];
    if (g.cells.length < 2) return [g];
    const sorted = [...g.cells].sort((a, b) => weightOf(b) - weightOf(a) || a.stateId.localeCompare(b.stateId));
    const halves: Group[] = [{key: `${g.key}#a`, cells: [], weight: 0}, {key: `${g.key}#b`, cells: [], weight: 0}];
    for (const c of sorted) { const h = halves[0].weight <= halves[1].weight ? halves[0] : halves[1]; h.cells.push(c); h.weight += weightOf(c); }
    return halves;
  };
  for (let guard = 0; list.length < parts.length && guard < 32; guard++) {
    list.sort((a, b) => b.weight - a.weight);
    const pieces = split(list[0]);
    if (pieces.length === 1) break;
    list = [...pieces, ...list.slice(1)];
  }
  list.sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));
  for (const g of list) {
    const target = parts.reduce((m, p) => (p.weight < m.weight ? p : m), parts[0]);
    target.regions.push(g.key);
    target.stateIds.push(...g.cells.map(c => c.stateId));
    target.routes.push(...new Set(g.cells.map(c => c.route).filter((r): r is string => !!r)));
    target.weight += g.weight;
  }
  for (const p of parts) p.routes = [...new Set(p.routes)];
  return parts;
}

/** The partition a slot starts from: devices rotate over the parts wave by wave, so each sees a different region. */
export const partitionIndexFor = (slot: Pick<PlannedSlot, 'deviceIndex' | 'wave'>, k: number) => (slot.deviceIndex + slot.wave) % Math.max(1, k);

/**
 * Duplicate share for bar M5: of all (device, cell) visits counted once per device, the share that landed on a cell
 * another device also visited.
 */
export function duplicateVisitShare(perDevice: Iterable<string>[]): number {
  const sets = perDevice.map(v => new Set(v));
  const count = new Map<string, number>();
  for (const s of sets) for (const id of s) count.set(id, (count.get(id) ?? 0) + 1);
  const total = sets.reduce((n, s) => n + s.size, 0);
  if (!total) return 0;
  const dup = sets.reduce((n, s) => n + [...s].filter(id => count.get(id)! > 1).length, 0);
  return dup / total;
}

// ---------------------------------------------------------------------------------------------------------------
// Leases, triggers, pipeline.
// ---------------------------------------------------------------------------------------------------------------

const LANE_LEASE = /^fixture:[A-Za-z0-9_.:@/-]{1,120}$/;
/** The lane's resource lease (environment.ts: a fixture restore needs the exclusive `fixture:<project>:<environment>`). */
export function laneLeaseName(projectName: string, environment: string): string {
  const name = `fixture:${projectName}:${environment}`;
  if (!LANE_LEASE.test(name)) throw Error(`Invalid lane lease name ${name}`);
  return name;
}
export type DeclaredLease = {name: string; mode: 'shared' | 'exclusive'};
/** Live slots hold the lane lease shared: any number of explorers, but never during a restore. */
export const slotLeases = (projectName: string, environment: string): DeclaredLease[] => [{name: laneLeaseName(projectName, environment), mode: 'shared'}];
/** A gate replay that restores lane data takes the lane lease exclusively; one that does not restore takes none. */
export const gateLeases = (projectName: string, environment: string, restores: boolean): DeclaredLease[] =>
  (restores ? [{name: laneLeaseName(projectName, environment), mode: 'exclusive'}] : []);

/** While a restoring gate waits or runs, no new slot is dispatched: running slots drain, the restore runs, slots resume. */
export function dispatchAllowed(stages: {stage: string; status: string; restores?: boolean}[]): boolean {
  return !stages.some(s => s.stage === 'gate' && s.restores && (s.status === 'queued' || s.status === 'running'));
}

export const gateEngineFor = (platform: string) => (platform === 'web' ? 'repro-gate' : 'repro-gate-mobile');

export function nextStage(stage: CampaignStage): CampaignStage | undefined {
  return CAMPAIGN_STAGES[CAMPAIGN_STAGES.indexOf(stage) + 1];
}

export function campaignTriggerKey(trigger: CampaignTrigger, ids: {policyId?: string | null; buildJobId?: string; day?: string; requestId?: string}): string {
  if (trigger === 'build-ready') return `build:${ids.buildJobId}:${ids.policyId ?? 'adhoc'}`;
  if (trigger === 'nightly') return `nightly:${ids.policyId}:${ids.day}`;
  return `manual:${ids.requestId}`;
}

/** The nightly campaign of a policy is due once per UTC day, from its hour on. */
export function nightlyDue(nightlyHourUtc: number | null | undefined, now: Date): string | undefined {
  if (nightlyHourUtc == null || now.getUTCHours() < nightlyHourUtc) return undefined;
  return now.toISOString().slice(0, 10);
}

const TERMINAL_JOB = ['passed', 'failed', 'blocked', 'cancelled', 'interrupted'];
export const isTerminalJob = (status: string) => TERMINAL_JOB.includes(status);
/** A slot finishes when its job reaches a product outcome; an infrastructure outcome blocks it. */
export function slotStatusFromJob(status: string): 'finished' | 'blocked' | undefined {
  if (status === 'passed' || status === 'failed') return 'finished';
  if (status === 'blocked' || status === 'cancelled' || status === 'interrupted') return 'blocked';
  return undefined;
}

export function campaignStatusFromSlots(slots: {status: string}[], stagesOpen: number): 'running' | 'finished' | 'blocked' {
  const open = slots.some(s => s.status === 'planned' || s.status === 'enqueued');
  if (open || stagesOpen > 0) return 'running';
  return slots.length && slots.every(s => s.status === 'blocked' || s.status === 'skipped' || s.status === 'cancelled') ? 'blocked' : 'finished';
}

/** Which bus events concern the campaign engine. */
export function campaignEventAction(e: {type: string; data: Record<string, unknown>}): {action: 'build-ready' | 'job-finished'; jobId: string} | undefined {
  if (e.type !== 'job.updated' || typeof e.data.id !== 'string') return undefined;
  const status = String(e.data.status ?? '');
  if (!isTerminalJob(status)) return undefined;
  if (status === 'passed' && (e.data.engine === 'flutter-build' || e.data.engine === 'apk-import')) return {action: 'build-ready', jobId: e.data.id};
  return {action: 'job-finished', jobId: e.data.id};
}

// ---------------------------------------------------------------------------------------------------------------
// Cluster and rank (deterministic; the explorer never grades itself — `confirmed` comes from the clean-room gate).
// ---------------------------------------------------------------------------------------------------------------

export type SlotFinding = {id: string; defectClass: string; route: string | null; probeKey: string; summary: string; confirmed: boolean; severity?: 'critical' | 'high' | 'medium' | 'low'};
export type FindingCluster = {key: string; defectClass: string; route: string; members: string[]; confirmed: number; severity: SlotFinding['severity']; summary: string};

const normRoute = (r: string | null) => (r ?? '/unknown').split('?')[0].replace(/\/\d+(?=\/|$)/g, '/:id').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':uuid');
const SEVERITY = ['low', 'medium', 'high', 'critical'] as const;

export function clusterFindings(findings: SlotFinding[]): FindingCluster[] {
  const by = new Map<string, FindingCluster>();
  for (const f of findings) {
    const route = normRoute(f.route);
    const key = `${f.defectClass}|${route}`;
    const c = by.get(key) ?? {key, defectClass: f.defectClass, route, members: [], confirmed: 0, severity: f.severity ?? 'medium', summary: f.summary.slice(0, 200)};
    c.members.push(f.id);
    if (f.confirmed) c.confirmed++;
    if (SEVERITY.indexOf(f.severity ?? 'medium') > SEVERITY.indexOf(c.severity ?? 'medium')) c.severity = f.severity;
    by.set(key, c);
  }
  return [...by.values()];
}

export function rankClusters(clusters: FindingCluster[]): (FindingCluster & {score: number; rank: number})[] {
  return clusters.map(c => ({...c, score: Number(((SEVERITY.indexOf(c.severity ?? 'medium') + 1) * (c.confirmed ? 2 : 1) * (1 + Math.log2(c.members.length))).toFixed(3))}))
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)).map((c, i) => ({...c, rank: i + 1}));
}

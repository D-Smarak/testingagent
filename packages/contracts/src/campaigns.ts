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
  /**
   * X5.4: how a device's next slot picks its frontier part. `sticky` (default): the part that continues the regions
   * of the device's previous slot, so explorers keep to their own parts of the map (bar M5); `rotate`: devices rotate
   * over the parts wave by wave (more device diversity per region, more duplicate visits).
   */
  assignment: z.enum(['sticky', 'rotate']).default('sticky'),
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
  const split = (g: Group, allowHalves = true): Group[] => {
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
    if (!allowHalves || g.cells.length < 2) return [g];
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
  // Balance: a region heavier than one device's fair share is split by its second path segment (never into cell
  // halves, so every part stays a set of whole regions a device can be fenced to).
  const fair = list.reduce((n, g) => n + g.weight, 0) / parts.length;
  const unsplittable = new Set<string>();
  for (let guard = 0; guard < 64; guard++) {
    list.sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));
    const heavy = list.find(g => g.weight > fair && !unsplittable.has(g.key) && !g.key.includes('/') && !g.key.includes('#'));
    if (!heavy) break;
    const pieces = split(heavy, false);
    if (pieces.length === 1) { unsplittable.add(heavy.key); continue; }
    list = [...pieces, ...list.filter(g => g !== heavy)];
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

/**
 * Seed frontier for a family the world graph does not know yet (a campaign's first wave on a new app): one pseudo-cell
 * per concrete route of the project's Feature Map (`/inbox`, `/me/wallet`; wildcard and argument routes skipped,
 * `/inbox/*` contributes `/inbox`). Without it every device of the first wave starts on the same home screen.
 */
export function catalogFrontier(routes: readonly string[]): FrontierCellLite[] {
  const out = new Map<string, FrontierCellLite>();
  for (const raw of routes) {
    const route = raw.replace(/\/\*$/, '');
    if (!route.startsWith('/') || route.includes('*') || route.includes(':') || route.length > 200) continue;
    out.set(route, {stateId: `catalog:${route}`, route, untriedActions: 1, stale: false});
  }
  return [...out.values()].sort((a, b) => a.route!.localeCompare(b.route!));
}

/** Routes of a project's Feature Map (`project.featureMap[].routes`), for `catalogFrontier`. */
export function featureMapRoutes(projectConfig: any): string[] {
  const map = Array.isArray(projectConfig?.featureMap) ? projectConfig.featureMap : [];
  return map.flatMap((f: any) => (Array.isArray(f?.routes) ? f.routes.filter((r: unknown): r is string => typeof r === 'string') : []));
}

/**
 * Does `route` lie in a partition region? `feed` matches `/feed` and everything under it, `feed/post` everything
 * under `/feed/post`, `feed/` (the split-off root of a region) only `/feed` itself, and a cell split `feed#a` matches
 * like `feed`.
 */
export function routeInRegion(route: string | null, region: string): boolean {
  if (!route) return false;
  const segs = route.split('?')[0].split('/').filter(Boolean);
  const key = region.split('#')[0];
  const want = key.split('/').filter(Boolean);
  if (!want.length) return segs.length === 0;
  // `regionOf` names the home route `/` region `root`.
  if (key === 'root' && segs.length === 0) return true;
  if (key.endsWith('/')) return segs.length === want.length && want.every((w, i) => segs[i] === w);
  return want.every((w, i) => segs[i] === w);
}

/**
 * X2.5/X5.5: the frontier part a campaign slot hands to its `mobile-explore` job (`input.campaign.frontier`), as the
 * device explorer reads it. Validated, fail-closed: a start route is a concrete in-app route (no argument, wildcard,
 * query or fragment), regions are partition keys (`feed`, `feed/post`, `feed/`, `feed#a`, `root`). Bounds match what
 * `dispatchCampaign` sends (at most 400 frontier cells, 60 routes, 200 state ids).
 */
export const campaignSlotFrontierSchema = z.object({
  regions: z.array(z.string().min(1).max(120).regex(/^[^\s?\u0000-\u001f]+$/)).max(400).default([]),
  routes: z.array(z.string().max(300)).max(60).optional(),
  stateIds: z.array(z.string().max(300)).max(200).optional(),
  startRoute: z.string().max(200).regex(/^\/[^\s?#*:]*$/).nullable().optional(),
  /** The frontier came from the Feature Map catalogue (empty world graph), not from cells the map has seen. */
  seeded: z.boolean().optional(),
  /** Keep the explorer in `regions` (jump back to `startRoute` when it leaves). Default: on when both are present. */
  fence: z.boolean().optional(),
  fenceMaxReturns: z.number().int().min(0).max(1000).optional(),
});
export type CampaignSlotFrontier = z.infer<typeof campaignSlotFrontierSchema>;
/** `input.campaign` on a campaign slot's explore job; other keys (ordinal, arm, build family) are not read on the worker. */
export const campaignSlotInputSchema = z.object({
  campaignId: z.string().max(64).optional(),
  slotId: z.string().max(64).optional(),
  frontier: campaignSlotFrontierSchema.optional(),
});

/** What the device explorer does with a slot frontier: the start jump and the region fence (both optional). */
export function frontierExploreOptions(frontier: CampaignSlotFrontier | undefined): {startRoute?: string; fence?: {regions: string[]; maxReturns?: number}} {
  const start = frontier?.startRoute ?? undefined;
  if (!start) return {};
  const regions = frontier!.regions ?? [];
  const fenceOn = frontier!.fence !== false && regions.length > 0;
  return {startRoute: start, ...(fenceOn ? {fence: {regions, ...(frontier!.fenceMaxReturns != null ? {maxReturns: frontier!.fenceMaxReturns} : {})}} : {})};
}

/** Sign-in and onboarding route prefixes the project declares (`targets[].explorer.authRoutePrefixes`). */
export function authRoutePrefixesOf(projectConfig: any): string[] {
  const targets = Array.isArray(projectConfig?.targets) ? projectConfig.targets : [];
  return [...new Set<string>(targets.flatMap((t: any) => (Array.isArray(t?.explorer?.authRoutePrefixes) ? t.explorer.authRoutePrefixes : []))
    .filter((p: unknown): p is string => typeof p === 'string' && p.startsWith('/')))];
}

/** Frontier cells worth a slot: not on a sign-in or onboarding screen (every device passes those anyway). */
export function explorableFrontier<T extends {route: string | null}>(cells: T[], authPrefixes: readonly string[]): T[] {
  return cells.filter(c => !c.route || !authPrefixes.some(p => c.route === p || c.route!.startsWith(p.endsWith('/') ? p : p + '/')));
}

/** The route a slot starts on: the shortest concrete (argument-free) route of its part, if any. */
export function partitionStartRoute(part: Pick<FrontierPartition, 'routes'>): string | undefined {
  return [...part.routes].filter(r => !r.includes(':') && !r.includes('*')).sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
}

/**
 * Sticky part choice: the part that shares the most regions (equal, or one inside the other) with the device's
 * previous slot; ties and no overlap fall back to `fallbackIndex` (the rotation). Empty parts are never chosen while
 * a non-empty one exists.
 */
export function stickyPartIndex(parts: Pick<FrontierPartition, 'regions' | 'stateIds' | 'routes'>[], previous: {regions?: readonly string[]; startRoute?: string | null} | undefined, fallbackIndex: number): number {
  const base = (r: string) => r.split('#')[0].replace(/\/$/, '');
  const related = (a: string, b: string) => { const x = base(a), y = base(b); return x === y || x.startsWith(y + '/') || y.startsWith(x + '/'); };
  const fallback = parts[fallbackIndex]?.stateIds.length || !parts.some(p => p.stateIds.length) ? fallbackIndex : parts.findIndex(p => p.stateIds.length);
  const prev = previous?.regions ?? [];
  if (!prev.length) return fallback;
  let best = -1, bestScore = 0;
  parts.forEach((p, i) => {
    // The region the device started in weighs most: that is where its explorer actually worked.
    const home = previous?.startRoute ? p.regions.some(r => routeInRegion(previous.startRoute!, r)) : false;
    const score = (home ? 100 : 0) + p.regions.filter(r => prev.some(q => related(r, q))).length;
    if (score > bestScore) { best = i; bestScore = score; }
  });
  return best >= 0 ? best : fallback;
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

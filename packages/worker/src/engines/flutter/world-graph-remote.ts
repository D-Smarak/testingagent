import type {WorldCellInput, WorldEdgeInput, WorldMergeBatch, WorldRecipeInput, RecipeStep} from '../../../../contracts/src/world-graph.ts';
import {MemoryWorldGraph, type WorldCell, type WorldCellKey, type WorldEdge, type WorldGraph, type WorldRecipe} from './explore-driver.ts';
import type {ExploreStepAction} from './explore-graph.ts';

/**
 * W10 X2.1 worker side of the world graph: implements the `WorldGraph` seam against the coordinator.
 *
 *  - `open()` reads the family's known cells, frontier and recipes once (`/api/v1/worker/world/snapshot`), so the
 *    synchronous seam calls (`recordCell`, `frontier`, `recipeTo`) never wait on the network.
 *  - Observations are buffered locally (aggregated per cell / edge / recipe) and flushed in batches to the fenced
 *    merge route, every `flushEvery` buffered items and at `flush()`. A failed flush keeps the buffer (bounded by
 *    `maxBuffer`, oldest dropped first) and never throws into the explorer.
 *  - If the coordinator is unreachable at `open()`, the caller gets a plain `MemoryWorldGraph` (today's behaviour).
 */
export type WorldTransport = (path: string, body: unknown) => Promise<any>;
export type RemoteWorldOptions = {
  job: {id: string; fence: string};
  project?: string;
  platform: WorldCellKey['platform'];
  buildFamily: string;
  buildId: string;
  transport?: WorldTransport;
  /** Flush after this many buffered items (cells + edges + recipes). */
  flushEvery?: number;
  /** Upper bound on buffered items while the coordinator is unreachable. */
  maxBuffer?: number;
  now?: () => string;
};
type Snapshot = {
  buildId: string | null;
  known: {stateId: string; route: string | null; stale: boolean; untriedActions: number; visits: number}[];
  frontier: {stateId: string; route: string | null; firstSeenAt: string; lastSeenAt: string; visits: number; untriedActions: number; stale: boolean}[];
  recipes: {stateId: string; route: string | null; steps: ExploreStepAction[]; addressed: RecipeStep[] | null; successRate: number | null; verifiedAt: string | null; stale: boolean}[];
};

const defaultTransport: WorldTransport = async (path, body) => {
  const {api} = await import('../../runtime.ts');
  return api(path, body, undefined, undefined, {timeoutMs: 8000});
};

/** Secret-free copy of a step for storage: typed secrets lose their text, labels are clipped. */
export function storableStep(step: ExploreStepAction): ExploreStepAction {
  const clip = (s: string) => s.slice(0, 80);
  if (step.kind === 'type') {
    const {text, redactedText, isSecret, ...rest} = step;
    return isSecret ? {...rest, label: clip(rest.label), text: '', redactedText: '[REDACTED]', isSecret: true} : {...rest, label: clip(rest.label), text: text.slice(0, 200), ...(redactedText ? {redactedText} : {})};
  }
  if ('label' in step) return {...step, label: clip(step.label)};
  return step;
}

export class RemoteWorldGraph implements WorldGraph {
  readonly local: MemoryWorldGraph;
  private readonly transport: WorldTransport;
  private readonly known = new Map<string, {stale: boolean}>();
  private readonly confirmed = new Set<string>();
  private readonly remoteFrontier = new Map<string, WorldCell>();
  private readonly remoteRecipes = new Map<string, WorldRecipe>();
  private readonly cells = new Map<string, WorldCellInput>();
  private readonly edges = new Map<string, WorldEdgeInput>();
  private readonly recipes = new Map<string, WorldRecipeInput>();
  private inflight: Promise<void> = Promise.resolve();
  readonly stats = {flushes: 0, failedFlushes: 0, sentCells: 0, sentEdges: 0, sentRecipes: 0, dropped: 0, degraded: false, lastError: undefined as string | undefined};
  private readonly key: Omit<WorldCellKey, 'stateId'>;
  private readonly now: () => string;

  constructor(private readonly opts: RemoteWorldOptions, snapshot?: Snapshot) {
    this.transport = opts.transport ?? defaultTransport;
    this.key = {project: opts.project ?? 'job', platform: opts.platform, buildFamily: opts.buildFamily};
    this.local = new MemoryWorldGraph(this.key);
    this.now = opts.now ?? (() => new Date().toISOString());
    if (snapshot) this.load(snapshot);
  }

  /** Open the family's map; falls back to an in-memory graph when the coordinator cannot be reached. */
  static async open(opts: RemoteWorldOptions): Promise<{graph: WorldGraph; remote: boolean; reason?: string}> {
    const transport = opts.transport ?? defaultTransport;
    try {
      const snap = await transport('/api/v1/worker/world/snapshot', {jobId: opts.job.id, fence: opts.job.fence, platform: opts.platform, buildFamily: opts.buildFamily, frontierLimit: 200});
      if (!snap || !Array.isArray(snap.known)) throw Error('malformed snapshot');
      return {graph: new RemoteWorldGraph(opts, snap as Snapshot), remote: true};
    } catch (e: any) {
      return {graph: new MemoryWorldGraph({project: opts.project ?? 'job', platform: opts.platform, buildFamily: opts.buildFamily}), remote: false, reason: String(e?.message ?? e).slice(0, 200)};
    }
  }

  private load(s: Snapshot) {
    // A snapshot taken on another build: nothing in it is confirmed on ours yet (the first merge stales it remotely too).
    const otherBuild = s.buildId !== this.opts.buildId;
    for (const k of s.known) this.known.set(k.stateId, {stale: k.stale || otherBuild});
    for (const f of s.frontier) this.remoteFrontier.set(f.stateId, {...this.key, ...f, stale: f.stale || otherBuild});
    if (otherBuild) {
      const at = this.now();
      for (const k of s.known) if (!this.remoteFrontier.has(k.stateId))
        this.remoteFrontier.set(k.stateId, {...this.key, stateId: k.stateId, route: k.route, firstSeenAt: at, lastSeenAt: at, visits: k.visits, untriedActions: k.untriedActions, stale: true});
    }
    for (const r of s.recipes) this.remoteRecipes.set(r.stateId, {stateId: r.stateId, steps: r.steps, ...(r.addressed ? {addressed: r.addressed} : {}),
      ...(r.verifiedAt ? {verifiedAt: r.verifiedAt} : {}), ...(r.successRate != null ? {successRate: r.successRate} : {})});
  }

  private buffered() { return this.cells.size + this.edges.size + this.recipes.size; }

  private maybeFlush() {
    const every = this.opts.flushEvery ?? 50;
    if (this.buffered() >= every) void this.flush();
  }

  recordCell(cell: {stateId: string; route: string | null; untriedActions: number; structureKey?: string}) {
    this.local.recordCell(cell);
    const prior = this.known.get(cell.stateId);
    const newEver = !prior;
    const newForBuild = !this.confirmed.has(cell.stateId) && (!prior || prior.stale);
    this.confirmed.add(cell.stateId);
    this.known.set(cell.stateId, {stale: false});
    this.remoteFrontier.delete(cell.stateId);
    const prev = this.cells.get(cell.stateId);
    this.cells.set(cell.stateId, {stateId: cell.stateId, route: cell.route ?? prev?.route ?? null, untriedActions: cell.untriedActions, visits: (prev?.visits ?? 0) + 1,
      seenAt: this.now(), ...(cell.structureKey ? {structureKey: cell.structureKey.slice(0, 80)} : prev?.structureKey ? {structureKey: prev.structureKey} : {})});
    this.maybeFlush();
    return {newForBuild, newEver};
  }

  recordEdge(edge: Omit<WorldEdge, 'count'>) {
    this.local.recordEdge(edge);
    const k = `${edge.fromState}\u0000${edge.actionKey}\u0000${edge.toState}`;
    const prev = this.edges.get(k);
    this.edges.set(k, {fromState: edge.fromState, toState: edge.toState, actionKey: edge.actionKey.slice(0, 240), changed: edge.changed || !!prev?.changed, count: (prev?.count ?? 0) + 1});
    this.maybeFlush();
  }

  recordRecipe(recipe: WorldRecipe) {
    const prevLocal = this.local.recipeTo(recipe.stateId);
    this.local.recordRecipe(recipe);
    if (this.local.recipeTo(recipe.stateId) === prevLocal && prevLocal) return;
    this.recipes.set(recipe.stateId, {stateId: recipe.stateId, steps: recipe.steps.map(storableStep), ...(recipe.addressed ? {addressed: recipe.addressed} : {}),
      ...(recipe.route !== undefined ? {route: recipe.route} : {})});
    this.maybeFlush();
  }

  /** Report a replay of a recipe on this build (updates the stored success rate; failures mark it stale). */
  reportReplay(recipe: WorldRecipe, ok: boolean) {
    this.recipes.set(recipe.stateId, {stateId: recipe.stateId, steps: recipe.steps.map(storableStep), ...(recipe.addressed ? {addressed: recipe.addressed} : {}),
      ...(recipe.route !== undefined ? {route: recipe.route} : {}), outcome: ok ? 'success' : 'failure'});
    this.maybeFlush();
  }

  frontier(limit = 20) {
    const local = this.local.frontier(10_000);
    const ids = new Set(local.map(c => c.stateId));
    const all = [...local, ...[...this.remoteFrontier.values()].filter(c => !ids.has(c.stateId))];
    const score = (c: WorldCell) => c.untriedActions + (c.stale ? 3 : 0);
    return all.filter(c => c.untriedActions > 0 || c.stale).sort((a, b) => score(b) - score(a) || a.visits - b.visits || a.stateId.localeCompare(b.stateId)).slice(0, limit);
  }

  recipeTo(stateId: string) { return this.local.recipeTo(stateId) ?? this.remoteRecipes.get(stateId); }

  /** Send everything buffered. Serialized; never throws (failures are kept for the next flush and counted). */
  flush(): Promise<void> {
    this.inflight = this.inflight.then(() => this.sendOnce());
    return this.inflight;
  }

  private async sendOnce() {
    if (!this.buffered()) return;
    const cells = [...this.cells.values()].slice(0, 1000), edges = [...this.edges.entries()].slice(0, 4000), recipes = [...this.recipes.values()].slice(0, 300);
    const batch: WorldMergeBatch = {platform: this.opts.platform as WorldMergeBatch['platform'], buildFamily: this.opts.buildFamily, buildId: this.opts.buildId,
      cells, edges: edges.map(([, e]) => e), recipes};
    try {
      await this.transport('/api/v1/worker/world/merge', {jobId: this.opts.job.id, fence: this.opts.job.fence, batch});
      // Remove exactly what was sent; anything recorded meanwhile stays (a cell re-recorded in flight keeps its new visits).
      for (const c of cells) {
        const cur = this.cells.get(c.stateId);
        if (cur === c) this.cells.delete(c.stateId);
        else if (cur) this.cells.set(c.stateId, {...cur, visits: Math.max(1, cur.visits - c.visits)});
      }
      for (const [k, e] of edges) {
        const cur = this.edges.get(k);
        if (cur === e) this.edges.delete(k);
        else if (cur) this.edges.set(k, {...cur, count: Math.max(1, cur.count - e.count)});
      }
      for (const r of recipes) if (this.recipes.get(r.stateId) === r) this.recipes.delete(r.stateId);
      this.stats.flushes++;
      this.stats.sentCells += cells.length;
      this.stats.sentEdges += edges.length;
      this.stats.sentRecipes += recipes.length;
      this.stats.degraded = false;
      if (this.buffered() >= (this.opts.flushEvery ?? 50)) await this.sendOnce();
    } catch (e: any) {
      this.stats.failedFlushes++;
      this.stats.degraded = true;
      this.stats.lastError = String(e?.message ?? e).slice(0, 200);
      this.trim();
    }
  }

  private trim() {
    const max = this.opts.maxBuffer ?? 5000;
    for (const m of [this.edges, this.cells, this.recipes] as Map<string, unknown>[]) {
      while (this.buffered() > max && m.size) {
        m.delete(m.keys().next().value!);
        this.stats.dropped++;
      }
    }
  }
}

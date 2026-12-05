/**
 * W11 exploration memory: what earlier `w10` runs on the same app learned, so the next run continues instead of
 * starting over (owner request, 2026-12-05).
 *
 * One JSON file per app key (target, package, app version or build SHA) in the worker state dir
 * (`<state>/explore-memory/<key>.json`); every run also leaves a copy in its evidence dir as an artefact. It holds:
 *  - the route templates reached (normalized routes) and, per template, the controls seen, tried and the slots tried;
 *  - the route edges (control → other template) and the dead ends and errors seen on each template;
 *  - the routes reached per run (the run-over-run metric) and the deeper targets for the next run.
 *
 * Carry-over (`CarryOver`): a control tried in an earlier run whose known destinations cannot reach any untried memory
 * frontier is "exhausted". The graph treats exhausted controls as lower-priority frontier: they are skipped while any
 * other frontier remains in the run, then they count again. Controls never tried, and controls on a known path toward
 * untried frontier, stay untried, so the walker spends its budget on new depth. Nothing is cleared on the device: the
 * memory only reorders what the rule walker would do anyway.
 *
 * Gated to the `w10` profile in `explore-core.ts`; `m9-baseline` never loads or writes it.
 */
import fs from 'node:fs';
import path from 'node:path';
import {isParameterizedRoute, normalizeRoute, type ExploreStepRecord, type ScreenGraph} from './explore-graph.ts';

export const EXPLORE_MEMORY_VERSION = 1;
const MAX_ROUTES = 2000;
const MAX_KEYS = 300;
const MAX_EDGES = 12;
const MAX_ERRORS = 20;
const MAX_RUNS = 50;
export const DEFAULT_MAX_TARGETS = 6;

export type RouteMemory = {
  /** Control keys seen on the template (any state, any run). */
  seen: string[];
  /** Control keys tried on the template. */
  tried: string[];
  /** Positional slots tried (parameterized templates only; same rule as the graph's template saturation). */
  slotsTried: string[];
  /** Slot of each seen control (parameterized templates only). */
  slotOf: Record<string, string>;
  /** Control key → other templates it led to. */
  edges: Record<string, string[]>;
  /** Controls confirmed dead (tapped twice, nothing changed). */
  dead: string[];
  /** Defects observed on arrival at this template (capped). */
  errors: string[];
  firstRunId: string;
  runs: number;
};

export type MemoryTarget = {route: string; path: {route: string; controlKey: string}[]};

export type MemoryRun = {runId: string; at: string; steps: number; routesReached: number; newRoutes: number; routes: string[]};

export type ExploreMemory = {
  version: number;
  key: {targetId: string; packageName: string; app: string};
  updatedAt: string;
  startRoute?: string;
  routes: Record<string, RouteMemory>;
  runs: MemoryRun[];
  /** Deeper targets for the next run (set when a run's coverage meets or passes the previous run's). */
  targets: MemoryTarget[];
};

export type MemoryKey = ExploreMemory['key'];

const safe = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);

export function memoryFileFor(stateDir: string, key: MemoryKey): string {
  return path.join(stateDir, 'explore-memory', `${safe(key.targetId)}__${safe(key.packageName)}__${safe(key.app)}.json`);
}

export function emptyMemory(key: MemoryKey): ExploreMemory {
  return {version: EXPLORE_MEMORY_VERSION, key, updatedAt: new Date(0).toISOString(), routes: {}, runs: [], targets: []};
}

/** Load a memory file; a missing, unreadable or other-version file is an empty memory (never an error). */
export function loadMemory(file: string, key: MemoryKey): ExploreMemory {
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as ExploreMemory;
    if (m?.version !== EXPLORE_MEMORY_VERSION || typeof m.routes !== 'object' || !Array.isArray(m.runs)) return emptyMemory(key);
    return {...m, key, targets: Array.isArray(m.targets) ? m.targets : []};
  } catch {
    return emptyMemory(key);
  }
}

export function saveMemory(file: string, m: ExploreMemory) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(m));
  fs.renameSync(tmp, file);
}

const addAll = (into: string[], from: Iterable<string>, cap = MAX_KEYS) => {
  const set = new Set(into);
  for (const v of from) { if (set.size >= cap) break; set.add(v); }
  return [...set];
};

const routeMem = (runId: string): RouteMemory => ({seen: [], tried: [], slotsTried: [], slotOf: {}, edges: {}, dead: [], errors: [], firstRunId: runId, runs: 0});

/** What one run contributes, read from its graph and trace. */
export function runRoutes(graph: ScreenGraph): string[] {
  return [...graph.routes].filter((r) => r !== '/unknown').sort();
}

/**
 * Merge one run into the memory (pure: returns a new memory). Union of seen/tried controls, slots, edges, dead ends and
 * errors per template; appends the run record; sets the next run's targets when this run's coverage meets or passes
 * the previous run's (`maxTargets`, default 6), else keeps the previous targets.
 */
export function mergeRun(prev: ExploreMemory, run: {runId: string; at?: string; graph: ScreenGraph; trace: readonly ExploreStepRecord[]; maxTargets?: number}): ExploreMemory {
  const m: ExploreMemory = structuredClone(prev);
  const {graph} = run;
  const known = new Set(Object.keys(m.routes));
  const reached = runRoutes(graph);
  const touched = new Set<string>();
  const get = (r: string) => {
    if (!m.routes[r]) { if (Object.keys(m.routes).length >= MAX_ROUTES) return undefined; m.routes[r] = routeMem(run.runId); }
    return m.routes[r];
  };
  for (const r of reached) { const rm = get(r); if (rm && !touched.has(r)) { rm.runs++; touched.add(r); } }
  for (const node of graph.states.values()) {
    const rm = get(node.route);
    if (!rm) continue;
    rm.seen = addAll(rm.seen, node.actionKeys);
    rm.tried = addAll(rm.tried, node.triedActionKeys);
    if (isParameterizedRoute(node.route) && node.slots) {
      for (const k of rm.seen) if (node.slots[k] && !rm.slotOf[k]) rm.slotOf[k] = node.slots[k];
    }
  }
  for (const [r, keys] of graph.routeTried) { const rm = get(r); if (rm) rm.tried = addAll(rm.tried, keys); }
  for (const [r, slots] of graph.routeTriedSlots) { const rm = get(r); if (rm) rm.slotsTried = addAll(rm.slotsTried, slots); }
  for (const e of graph.edges) {
    const from = graph.states.get(e.fromState)?.route;
    const to = graph.states.get(e.toState)?.route;
    if (!from || !to || from === to || to === '/unknown') continue;
    const rm = get(from);
    if (rm) rm.edges[e.actionKey] = addAll(rm.edges[e.actionKey] ?? [], [to], MAX_EDGES);
  }
  for (const d of graph.confirmedDeadControls()) { const rm = get(d.route); if (rm) rm.dead = addAll(rm.dead, [d.controlKey]); }
  for (const t of run.trace) {
    if (!t.defects?.length) continue;
    const rm = get(normalizeRoute(t.toRoute));
    if (rm) rm.errors = addAll(rm.errors, t.defects.map((d) => String(d).slice(0, 160)), MAX_ERRORS);
  }
  const firstRoute = run.trace.find((t) => t.source !== 'bootstrap')?.fromRoute ?? run.trace[0]?.fromRoute;
  if (!m.startRoute && firstRoute) m.startRoute = normalizeRoute(firstRoute);
  const record: MemoryRun = {runId: run.runId, at: run.at ?? new Date().toISOString(), steps: run.trace.length, routesReached: reached.length,
    newRoutes: reached.filter((r) => !known.has(r)).length, routes: reached.slice(0, 500)};
  const last = m.runs.at(-1);
  m.runs = [...m.runs, record].slice(-MAX_RUNS);
  if (!last || record.routesReached >= last.routesReached) m.targets = new CarryOver(m).deeperTargets(run.maxTargets ?? DEFAULT_MAX_TARGETS);
  m.updatedAt = record.at;
  return m;
}

/** The carry-over view of a memory: what is exhausted, what still leads to untried frontier, and the deeper targets. */
export class CarryOver {
  private readonly tried = new Map<string, Set<string>>();
  private readonly slotsTried = new Map<string, Set<string>>();
  /** Templates that have untried memory frontier or reach one through known edges. */
  readonly reachesFrontier = new Set<string>();
  readonly frontierRoutes = new Set<string>();
  readonly memory: ExploreMemory;
  constructor(memory: ExploreMemory) {
    this.memory = memory;
    const reverse = new Map<string, Set<string>>();
    for (const [r, rm] of Object.entries(memory.routes)) {
      this.tried.set(r, new Set(rm.tried));
      this.slotsTried.set(r, new Set(rm.slotsTried));
      for (const dests of Object.values(rm.edges)) for (const d of dests) {
        if (!reverse.has(d)) reverse.set(d, new Set());
        reverse.get(d)!.add(r);
      }
    }
    for (const r of Object.keys(memory.routes)) if (this.untriedOn(r).length) this.frontierRoutes.add(r);
    const queue = [...this.frontierRoutes];
    for (const r of queue) this.reachesFrontier.add(r);
    while (queue.length) {
      const r = queue.shift()!;
      for (const p of reverse.get(r) ?? []) if (!this.reachesFrontier.has(p)) { this.reachesFrontier.add(p); queue.push(p); }
    }
  }

  get loadedRuns() { return this.memory.runs.length; }
  get knownRoutes() { return Object.keys(this.memory.routes); }

  /** Controls seen on a template that no run has tried (by key or, on a parameterized template, by slot). */
  untriedOn(route: string): string[] {
    const rm = this.memory.routes[route];
    if (!rm) return [];
    const tried = this.tried.get(route)!;
    const slots = this.slotsTried.get(route)!;
    const dead = new Set(rm.dead);
    return rm.seen.filter((k) => !tried.has(k) && !dead.has(k) && !(rm.slotOf[k] && slots.has(rm.slotOf[k])));
  }

  /**
   * True when `key` on `route` was tried in an earlier run and nothing untried lies behind it: every known destination
   * cannot reach untried frontier, or (no destination: a dead end or a same-template change) the template itself has
   * no untried control left. Unknown templates and untried controls are never exhausted.
   */
  exhausted(route: string, key: string): boolean {
    const r = normalizeRoute(route);
    const rm = this.memory.routes[r];
    if (!rm || !this.tried.get(r)!.has(key)) return false;
    const dests = rm.edges[key] ?? [];
    if (!dests.length) return !this.frontierRoutes.has(r);
    return dests.every((d) => !this.reachesFrontier.has(d));
  }

  /** Untried frontier templates with the shortest known control path from the start template (bounded). */
  deeperTargets(max: number): MemoryTarget[] {
    const start = this.memory.startRoute;
    if (!start || max <= 0) return [];
    const prevHop = new Map<string, {from: string; controlKey: string}>();
    const seen = new Set([start]);
    const order: string[] = [start];
    for (let i = 0; i < order.length; i++) {
      const r = order[i];
      for (const [k, dests] of Object.entries(this.memory.routes[r]?.edges ?? {})) for (const d of dests) {
        if (seen.has(d)) continue;
        seen.add(d); prevHop.set(d, {from: r, controlKey: k}); order.push(d);
      }
    }
    const out: MemoryTarget[] = [];
    // Deepest first: the walker reaches shallow frontier anyway; explicit goals are for what lies far down.
    const ranked = order.map((r, i) => ({r, i})).filter(({r}) => this.frontierRoutes.has(r) && r !== start).sort((a, b) => b.i - a.i);
    for (const {r} of ranked) {
      if (out.length >= max) break;
      const p: MemoryTarget['path'] = [];
      for (let cur = r; prevHop.has(cur); cur = prevHop.get(cur)!.from) p.unshift({route: prevHop.get(cur)!.from, controlKey: prevHop.get(cur)!.controlKey});
      out.push({route: r, path: p});
    }
    return out;
  }
}

/** Goal text for the AI arm (the rule walker reaches targets through the carry-over frontier). */
export function targetGoals(targets: readonly MemoryTarget[]): string[] {
  return targets.map((t) => `Reach ${t.route}${t.path.length ? ` via ${t.path.map((h) => `${h.route} → ${h.controlKey}`).join(', ')}` : ''} and try its untried controls`);
}

/** Run-result metric: routes reached this run, new versus the memory loaded at start, cumulative, targets hit. */
export type CarryOverSummary = {
  enabled: true;
  store: 'worker-state';
  memoryFile: string;
  key: MemoryKey;
  loadedRuns: number;
  knownRoutesBefore: number;
  routesReached: number;
  newRoutes: number;
  cumulativeRoutes: number;
  targets: MemoryTarget[];
  targetsReached: number;
  nextTargets: number;
  lowPrioritySkips: number;
  previousRoutesReached: number | null;
};

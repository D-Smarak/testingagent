import {createHash} from 'node:crypto';
import {
  CONTROL_SLOT_PREFIX, emptyMemory, emptyRouteMemory, exploreMemorySchema, untriedControls,
  type ExplorationContribution, type ExploreMemory, type MemoryTarget, type RouteMemory,
} from '../../../../contracts/src/exploration-memory.ts';
import {api} from '../../runtime.ts';
import {redactText} from '../../shared/redact.ts';
import {isParameterizedRoute, normalizeRoute, type ExploreStepRecord, type ScreenGraph} from './explore-graph.ts';

const controlId = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 32);
const memoryRoute = (route: string) => normalizeRoute(redactText(route));

export type ExploreMemoryStore = {
  load(): Promise<ExploreMemory>;
  merge(contribution: ExplorationContribution): Promise<ExploreMemory>;
};

export function coordinatorExploreMemory(job: {id: string; fence: string}, signal?: AbortSignal): ExploreMemoryStore {
  const url = '/api/v1/worker/jobs/' + job.id + '/exploration-memory';
  const request = async (body?: ExplorationContribution) =>
    exploreMemorySchema.parse(await api(url, body, job, undefined, {signal, timeoutMs: 8000}));
  return {load: () => request(), merge: request};
}

/** Collect templates and control identities without saving UI labels, action arguments or error text. */
export function collectRun(graph: ScreenGraph, trace: readonly ExploreStepRecord[], exploreStartStep = 0): ExplorationContribution {
  const routes = new Map<string, RouteMemory>();
  const get = (raw: string) => {
    const route = memoryRoute(raw);
    if (route === '/unknown' || Object.hasOwn(Object.prototype, route)) return undefined;
    if (!routes.has(route) && routes.size < 2000) routes.set(route, emptyRouteMemory());
    return routes.get(route);
  };
  const add = (list: string[], value: string, cap = 300) => {
    if (list.length < cap && !list.includes(value)) list.push(value);
  };
  for (const route of graph.routes) get(route);
  for (const node of graph.states.values()) {
    const saved = get(node.route);
    if (!saved) continue;
    for (const key of node.actionKeys) {
      const id = controlId(key);
      add(saved.seen, id);
      const slot = node.slots?.[key];
      if (slot && isParameterizedRoute(node.route) && saved.seen.includes(id)) saved.slotOf[id] ??= slot;
    }
    for (const key of node.triedActionKeys) add(saved.tried, controlId(key));
  }
  for (const [route, slots] of graph.routeTriedSlots) {
    const saved = get(route);
    if (saved && isParameterizedRoute(route)) for (const slot of slots) add(saved.slotsTried, slot);
  }
  for (const edge of graph.edges) {
    const from = graph.states.get(edge.fromState)?.route;
    const to = graph.states.get(edge.toState)?.route;
    if (!from) continue;
    const saved = get(from);
    if (!saved) continue;
    // A down-scroll that exposed nothing in this exact abstract state is also exhausted.
    if (edge.actionKey === 'scroll:DOWN' && !edge.changed) add(saved.tried, controlId(`scan:${edge.fromState}`));
    if (edge.kind !== 'tap' || !edge.changed || !to || from === to || !routes.has(memoryRoute(to))) continue;
    const id = controlId(edge.actionKey);
    if (saved.tried.includes(id)) add(saved.edges[id] ??= [], memoryRoute(to), 12);
  }
  for (const dead of graph.confirmedDeadControls()) {
    const saved = get(dead.route);
    if (saved) add(saved.dead, controlId(dead.controlKey));
  }
  for (const step of trace) {
    const saved = get(step.toRoute);
    if (saved) for (const defect of step.defects ?? []) add(saved.errors, redactText(defect).slice(0, 160), 20);
  }
  const from = trace[exploreStartStep]?.fromRoute;
  const start = from && memoryRoute(from);
  return {steps: trace.length, routes: Object.fromEntries(routes),
    ...(start && routes.has(start) ? {startRoute: start} : {})};
}

/** Previous controls remain useful if they lead to a template with unfinished work. */
export class CarryOver {
  private readonly reachesFrontier = new Set<string>();
  /** D-43: routes of features an earlier run had in scope but did not exercise (targets even without untried controls). */
  private readonly featureRoutes = new Set<string>();

  constructor(readonly memory: ExploreMemory = emptyMemory()) {
    for (const id of memory.pendingFeatures ?? []) for (const route of memory.features?.[id]?.routes ?? []) this.featureRoutes.add(route);
    const reverse = new Map<string, Set<string>>();
    for (const [route, saved] of Object.entries(memory.routes)) {
      if (untriedControls(saved).length) this.reachesFrontier.add(route);
      for (const destinations of Object.values(saved.edges)) for (const destination of destinations) {
        if (!reverse.has(destination)) reverse.set(destination, new Set());
        reverse.get(destination)!.add(route);
      }
    }
    // Set iteration visits newly added parents as well.
    for (const route of this.reachesFrontier) {
      for (const parent of reverse.get(route) ?? []) this.reachesFrontier.add(parent);
    }
  }

  exhausted(rawRoute: string, key: string, slot?: string): boolean {
    const route = memoryRoute(rawRoute);
    const saved = this.memory.routes[route];
    if (!saved) return false;
    const id = controlId(key);
    const triedSlot = slot?.startsWith(CONTROL_SLOT_PREFIX) && isParameterizedRoute(route) && saved.slotsTried.includes(slot);
    if (!saved.tried.includes(id) && !saved.dead.includes(id) && !triedSlot) return false;
    const leadsToFrontier = (destinations: readonly string[]) =>
      destinations.some(destination => this.reachesFrontier.has(destination));
    if (leadsToFrontier(saved.edges[id] ?? [])) return false;
    // Instance-labelled openers may present a different key in the same template slot.
    return !triedSlot || !Object.entries(saved.edges).some(([tried, destinations]) =>
      saved.slotOf[tried] === slot && leadsToFrontier(destinations));
  }

  /** Pick a visible, unused hop toward the deepest pending goal. All taps still use live driver controls. */
  targetHop(rawRoute: string, keys: readonly string[], reached: ReadonlySet<string>): string | undefined {
    if (!this.memory.targets.length) return undefined;
    const route = memoryRoute(rawRoute);
    const byId = new Map(keys.map(key => [controlId(key), key]));
    for (const target of this.memory.targets) {
      if (reached.has(target.route) || (!this.reachesFrontier.has(target.route) && !this.featureRoutes.has(target.route))) continue;
      const hop = target.path.find(item => item.route === route && byId.has(item.controlKey));
      if (hop) return byId.get(hop.controlKey);
    }
    return undefined;
  }
}

export type CarryOverSummary = {
  store: 'coordinator-artifact' | 'provided';
  status: 'saved' | 'load-failed' | 'merge-failed';
  runIndex: number | null;
  routesReached: number;
  newRoutes: number | null;
  cumulativeRoutes: number | null;
  targets: MemoryTarget[];
  targetsReached: number;
  nextTargets: number | null;
  /** D-42: what the run started from (memory loaded before the first step). */
  startedFrom: {runs: number; routes: number; lastRunId: string | null};
  /** D-42: controls this run tried, and dead controls it confirmed that the memory did not know yet. */
  controlsTried: number;
  newDeadControls: number;
  /** D-42: one line for the run summary and the dashboard: `learned this run: …`. */
  learned: string;
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** D-42: the run-level `learned this run: …` line. Every number comes from the carry-over summary itself. */
export function learnedLine(s: Omit<CarryOverSummary, 'learned'>): string {
  const from = `started from ${plural(s.startedFrom.routes, 'route')} of ${plural(s.startedFrom.runs, 'earlier run')}`;
  if (s.status === 'merge-failed') return `learned this run: nothing saved, the memory merge failed (${plural(s.routesReached, 'route')} reached)`;
  if (s.status === 'load-failed') return `learned this run: ${plural(s.routesReached, 'route')} reached and saved, but the earlier memory could not be loaded, ` +
    `so this run did not start from it; memory now ${plural(s.cumulativeRoutes ?? 0, 'route')} after run ${s.runIndex ?? '?'}`;
  return `learned this run: ${s.newRoutes ?? 0} new of ${plural(s.routesReached, 'route')} reached, ${plural(s.controlsTried, 'control')} tried, ` +
    `${plural(s.newDeadControls, 'new dead control')}, ${s.targetsReached}/${s.targets.length} memory targets reached; ` +
    `memory now ${plural(s.cumulativeRoutes ?? 0, 'route')} after run ${s.runIndex ?? '?'} with ${plural(s.nextTargets ?? 0, 'target')} for the next run (${from})`;
}

import {z} from 'zod';

const MAX_ROUTES = 2000;
const MAX_CONTROLS = 300;
const MAX_DESTINATIONS = 12;
const MAX_ERRORS = 20;
const MAX_RUNS = 50;
const MAX_TARGETS = 6;
const MAX_PATH = 12;
const MAX_FEATURES = 600;
const MAX_FEATURE_ROUTES = 4;
/** D-43: at most this many of the next run's targets lead to features not yet exercised (the rest stay the deepest frontier). */
const MAX_FEATURE_TARGETS = 3;

/** Separates control slots with label identity from the original position-only slots. */
export const CONTROL_SLOT_PREFIX = 'v2:';

const routeSchema = z.string().min(1).max(180).refine(route => route !== '/unknown' && !Object.hasOwn(Object.prototype, route));
const controlSchema = z.string().regex(/^[a-f0-9]{32}$/);
const slotSchema = z.string().min(1).max(80);
const routeMemorySchema = z.object({
  seen: z.array(controlSchema).max(MAX_CONTROLS),
  tried: z.array(controlSchema).max(MAX_CONTROLS),
  slotsTried: z.array(slotSchema).max(MAX_CONTROLS),
  slotOf: z.record(controlSchema, slotSchema),
  edges: z.record(controlSchema, z.array(routeSchema).max(MAX_DESTINATIONS)),
  dead: z.array(controlSchema).max(MAX_CONTROLS),
  errors: z.array(z.string().max(160)).max(MAX_ERRORS),
});
const routesSchema = z.record(routeSchema, routeMemorySchema).refine(routes => Object.keys(routes).length <= MAX_ROUTES);
const targetSchema = z.object({
  route: routeSchema,
  path: z.array(z.object({route: routeSchema, controlKey: controlSchema})).max(MAX_PATH),
});

const featureIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);
/** D-43: one run's feature coverage (catalogue ids only; no labels): routes where each feature's control was seen. */
const featureContributionSchema = z.object({
  reached: z.record(featureIdSchema, z.array(routeSchema).max(MAX_FEATURE_ROUTES)).refine(r => Object.keys(r).length <= MAX_FEATURES),
  exercised: z.array(featureIdSchema).max(MAX_FEATURES),
  /** Active features in scope this run did not exercise: their known routes become the next run's first targets. */
  pending: z.array(featureIdSchema).max(MAX_FEATURES),
});
const featureMemorySchema = z.object({
  reachedRuns: z.number().int().nonnegative(),
  exercisedRuns: z.number().int().nonnegative(),
  routes: z.array(routeSchema).max(MAX_FEATURE_ROUTES),
});

export const explorationContributionSchema = z.object({
  steps: z.number().int().nonnegative().max(100_000),
  startRoute: routeSchema.optional(),
  routes: routesSchema,
  features: featureContributionSchema.optional(),
});
export type ExplorationContribution = z.infer<typeof explorationContributionSchema>;
export type RouteMemory = z.infer<typeof routeMemorySchema>;
export type MemoryTarget = z.infer<typeof targetSchema>;

const runSchema = z.object({
  runId: z.string(),
  runIndex: z.number().int().positive(),
  steps: z.number().int().nonnegative(),
  routes: z.array(routeSchema).max(MAX_ROUTES),
  newRoutes: z.number().int().nonnegative(),
});

export const exploreMemorySchema = z.object({
  version: z.literal(1),
  startRoute: routeSchema.optional(),
  routes: routesSchema,
  runs: z.array(runSchema).max(MAX_RUNS),
  targets: z.array(targetSchema).max(MAX_TARGETS),
  /** D-43: cross-run feature coverage (absent in memories written before the feature catalogue). */
  features: z.record(featureIdSchema, featureMemorySchema).refine(r => Object.keys(r).length <= MAX_FEATURES).optional(),
  /** D-43: active features in scope that the latest run with a feature brief did not exercise. */
  pendingFeatures: z.array(featureIdSchema).max(MAX_FEATURES).optional(),
});
export type FeatureMemory = z.infer<typeof featureMemorySchema>;
export type ExploreMemory = z.infer<typeof exploreMemorySchema>;

export function emptyMemory(): ExploreMemory {
  return {version: 1, routes: {}, runs: [], targets: []};
}

export function emptyRouteMemory(): RouteMemory {
  return {seen: [], tried: [], slotsTried: [], slotOf: {}, edges: {}, dead: [], errors: []};
}

function union<T>(a: readonly T[], b: readonly T[], cap: number): T[] {
  return [...new Set([...a, ...b])].slice(0, cap);
}

export function untriedControls(route: RouteMemory): string[] {
  const done = new Set([...route.tried, ...route.dead]);
  const slots = new Set(route.slotsTried.filter(slot => slot.startsWith(CONTROL_SLOT_PREFIX)));
  return route.seen.filter(key => !done.has(key) && !slots.has(route.slotOf[key]));
}

/** Shortest observed tap paths from the start route to every reachable template (BFS order). */
function shortestPaths(memory: ExploreMemory): MemoryTarget[] {
  if (!memory.startRoute) return [];
  const queue: MemoryTarget[] = [{route: memory.startRoute, path: []}];
  const seen = new Set([memory.startRoute]);
  for (const current of queue) {
    if (current.path.length === MAX_PATH) continue;
    for (const [controlKey, destinations] of Object.entries(memory.routes[current.route]?.edges ?? {})) {
      for (const route of destinations) {
        if (seen.has(route)) continue;
        seen.add(route);
        queue.push({route, path: [...current.path, {route: current.route, controlKey}]});
      }
    }
  }
  return queue;
}

/** Find reachable unfinished templates using the shortest observed tap paths, deepest first. */
function deeperTargets(memory: ExploreMemory, paths = shortestPaths(memory)): MemoryTarget[] {
  return paths.slice(1)
    .filter(({route}) => memory.routes[route] && untriedControls(memory.routes[route]).length > 0)
    .sort((a, b) => b.path.length - a.path.length)
    .slice(0, MAX_TARGETS);
}

/**
 * D-43: targets for the next run. Routes where a pending (active, in scope, not yet exercised) feature's control was
 * seen come first, features never reached in any run before the others; then the deepest unfinished templates.
 */
function nextTargets(memory: ExploreMemory): MemoryTarget[] {
  const paths = shortestPaths(memory);
  const byRoute = new Map(paths.map(p => [p.route, p]));
  const out: MemoryTarget[] = [];
  const pending = [...(memory.pendingFeatures ?? [])].filter(id => memory.features?.[id])
    .sort((a, b) => memory.features![a]!.exercisedRuns - memory.features![b]!.exercisedRuns || memory.features![a]!.reachedRuns - memory.features![b]!.reachedRuns);
  for (const id of pending) {
    if (out.length >= MAX_FEATURE_TARGETS) break;
    for (const route of memory.features![id]!.routes) {
      const p = byRoute.get(route);
      if (p && p.path.length && !out.some(t => t.route === route)) { out.push(p); break; }
    }
  }
  for (const t of deeperTargets(memory, paths)) if (out.length < MAX_TARGETS && !out.some(o => o.route === t.route)) out.push(t);
  return out.slice(0, MAX_TARGETS);
}

/** D-43: fold one run's feature coverage into the memory's per-feature counts. */
function mergeFeatures(previous: ExploreMemory, delta: ExplorationContribution['features']): Pick<ExploreMemory, 'features' | 'pendingFeatures'> {
  if (!delta) return {...(previous.features ? {features: previous.features} : {}), ...(previous.pendingFeatures ? {pendingFeatures: previous.pendingFeatures} : {})};
  const features: Record<string, FeatureMemory> = {...(previous.features ?? {})};
  const exercised = new Set(delta.exercised);
  for (const id of new Set([...Object.keys(delta.reached), ...delta.exercised])) {
    if (!features[id] && Object.keys(features).length >= MAX_FEATURES) continue;
    const old = features[id] ?? {reachedRuns: 0, exercisedRuns: 0, routes: []};
    features[id] = {reachedRuns: old.reachedRuns + 1, exercisedRuns: old.exercisedRuns + (exercised.has(id) ? 1 : 0),
      routes: union(delta.reached[id] ?? [], old.routes, MAX_FEATURE_ROUTES)};
  }
  return {features, pendingFeatures: delta.pending.filter(id => !exercised.has(id)).slice(0, MAX_FEATURES)};
}

/** Call with the latest snapshot under the store's write lock. A retried job contributes once. */
export function mergeRun(previous: ExploreMemory, runId: string, contribution: ExplorationContribution): ExploreMemory {
  if (previous.runs.some(run => run.runId === runId)) return previous;
  const routes = {...previous.routes};
  let retainedRoutes = Object.keys(routes).length;
  for (const [route, delta] of Object.entries(contribution.routes)) {
    const old = routes[route];
    if (!old && retainedRoutes >= MAX_ROUTES) continue;
    if (!old) retainedRoutes++;
    const before = old ?? emptyRouteMemory();
    const seen = union(before.seen, delta.seen, MAX_CONTROLS);
    const tried = union(before.tried, delta.tried, MAX_CONTROLS);
    const edges: RouteMemory['edges'] = {};
    for (const key of tried) {
      const destinations = union(before.edges[key] ?? [], delta.edges[key] ?? [], MAX_DESTINATIONS);
      if (destinations.length) edges[key] = destinations;
    }
    const slotOf = Object.fromEntries(seen.flatMap(key => {
      const slot = delta.slotOf[key] ?? before.slotOf[key];
      return slot?.startsWith(CONTROL_SLOT_PREFIX) ? [[key, slot]] : [];
    }));
    routes[route] = {
      seen, tried, edges, slotOf,
      slotsTried: union(before.slotsTried.filter(slot => slot.startsWith(CONTROL_SLOT_PREFIX)),
        delta.slotsTried.filter(slot => slot.startsWith(CONTROL_SLOT_PREFIX)), MAX_CONTROLS),
      dead: union(before.dead, delta.dead, MAX_CONTROLS).filter(key => !edges[key]),
      errors: union(before.errors, delta.errors, MAX_ERRORS),
    };
  }
  const reached = Object.keys(contribution.routes);
  const last = previous.runs.at(-1);
  const record = {
    runId, runIndex: (last?.runIndex ?? 0) + 1, steps: contribution.steps, routes: reached,
    newRoutes: reached.filter(route => !Object.hasOwn(previous.routes, route)).length,
  };
  const merged = {
    ...previous, startRoute: contribution.startRoute ?? previous.startRoute, routes,
    runs: [...previous.runs, record].slice(-MAX_RUNS),
    ...mergeFeatures(previous, contribution.features),
  };
  // A shorter run keeps the earlier frontier targets, unless it brought feature coverage (its pending features lead).
  if (!last || reached.length >= last.routes.length || contribution.features) merged.targets = nextTargets(merged);
  return merged;
}

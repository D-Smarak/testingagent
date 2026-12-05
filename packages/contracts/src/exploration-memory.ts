import {z} from 'zod';

const MAX_ROUTES = 2000;
const MAX_CONTROLS = 300;
const MAX_DESTINATIONS = 12;
const MAX_ERRORS = 20;
const MAX_RUNS = 50;
const MAX_TARGETS = 6;
const MAX_PATH = 12;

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

export const explorationContributionSchema = z.object({
  steps: z.number().int().nonnegative().max(100_000),
  startRoute: routeSchema.optional(),
  routes: routesSchema,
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
});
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

/** Find reachable unfinished templates using the shortest observed tap paths, deepest first. */
function deeperTargets(memory: ExploreMemory): MemoryTarget[] {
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
  return queue.slice(1)
    .filter(({route}) => memory.routes[route] && untriedControls(memory.routes[route]).length > 0)
    .sort((a, b) => b.path.length - a.path.length)
    .slice(0, MAX_TARGETS);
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
  };
  if (!last || reached.length >= last.routes.length) merged.targets = deeperTargets(merged);
  return merged;
}

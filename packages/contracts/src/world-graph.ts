import {z} from 'zod';
import {sha256Hex} from './locator-cache.ts';

/**
 * W10 X2.1 — the world graph kept across runs (pure; shared by the coordinator service and the worker client).
 *
 * The map is keyed per project, platform and build family (Appendix F). A *cell* is one known screen state, an *edge*
 * one observed transition, a *recipe* the shortest replayable path to a cell. A build family groups builds that are
 * comparable (same package / flavour); a new build inside the family makes every cell stale until a run revisits it,
 * so the explorer knows which parts of the map it has not yet confirmed on the build under test.
 *
 * Only synthetic lanes write the map: environments of kind `local` (the `local` stack) and `qa` (`qa-clone`, task C3,
 * CONTRACTS §3). A job on a staging (`staging-live`) or production environment is refused, so no Class 1 observation
 * enters the map.
 */

export const WORLD_PLATFORMS = ['android', 'ios', 'web', 'headless', 'gym'] as const;
export type WorldPlatform = (typeof WORLD_PLATFORMS)[number];
export const worldPlatformSchema = z.enum(WORLD_PLATFORMS);
export const BUILD_FAMILY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
export const buildFamilySchema = z.string().regex(BUILD_FAMILY);
/** A build inside a family: a sha256, a build job id, or a gym seed id. */
export const buildIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/);
const stateIdSchema = z.string().min(1).max(220);
const routeSchema = z.string().max(240).nullable();

/** Environment kinds whose jobs may write the world graph (synthetic data only, Class 0: `local` and `qa`). */
export const WORLD_GRAPH_LANE_KINDS = ['local', 'qa'] as const;
export function worldGraphLaneAllowed(kind: string | null | undefined): boolean {
  return !!kind && (WORLD_GRAPH_LANE_KINDS as readonly string[]).includes(kind);
}

/** Comparable builds: `<platform>:<package or app id>[:<flavor>]`, clipped to the schema. */
export function buildFamilyOf(opts: {platform: string; packageName?: string | null; flavor?: string | null}): string {
  const parts = [opts.platform, opts.packageName || 'app', ...(opts.flavor ? [opts.flavor] : [])].map(p => p.replace(/[^A-Za-z0-9._-]+/g, '-'));
  return parts.join(':').replace(/^[^A-Za-z0-9]+/, '').slice(0, 120) || 'any';
}

// ---------------------------------------------------------------------------------------------------------------
// Recipe steps: flow v2-style steps that address controls by role and list position, never by data text.
// ---------------------------------------------------------------------------------------------------------------

export const CONTROL_ROLES = ['textField', 'button', 'checkbox', 'tap'] as const;
export const SCREEN_BANDS = ['top', 'mid', 'bottom'] as const;

/**
 * How a recipe step finds its control on a later run. `ordinal` is the control's position among same-role controls
 * in the same screen band (reading order), `ofRole` how many there were. `stableLabel` is kept only for app chrome
 * (never volatile feed text), `identifier` only for developer keys.
 */
export const controlAddressSchema = z.object({
  role: z.enum(CONTROL_ROLES),
  band: z.enum(SCREEN_BANDS),
  ordinal: z.number().int().min(0).max(500),
  ofRole: z.number().int().min(1).max(500),
  stableLabel: z.string().min(1).max(80).optional(),
  identifier: z.string().min(1).max(120).optional(),
  /** Normalised [x, y, w, h] of the control when recorded (position signal; 0..1 of the viewport). */
  rectNorm: z.tuple([z.number(), z.number(), z.number(), z.number()]),
}).strict();
export type ControlAddress = z.infer<typeof controlAddressSchema>;

const expectSchema = z.object({route: z.string().max(240).optional(), structureKey: z.string().max(80).optional()}).strict();
const targeted = <K extends string>(op: K) => z.object({op: z.literal(op), target: controlAddressSchema, expect: expectSchema.optional()}).strict();

export const recipeStepSchema = z.discriminatedUnion('op', [
  targeted('tap'),
  targeted('double-tap'),
  targeted('long-press'),
  z.object({
    op: z.literal('type'), target: controlAddressSchema,
    /** Synthetic, non-secret text only. Secrets travel as a `{{secret:<role>.<field>}}` reference (flow v2). */
    text: z.string().max(200).optional(),
    secretRef: z.object({role: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/), field: z.enum(['email', 'password', 'phone', 'username', 'identifier'])}).strict().optional(),
    expect: expectSchema.optional(),
  }).strict(),
  z.object({op: z.literal('scroll'), direction: z.enum(['DOWN', 'UP']), expect: expectSchema.optional()}).strict(),
  z.object({op: z.literal('swipe'), direction: z.enum(['LEFT', 'RIGHT']), expect: expectSchema.optional()}).strict(),
  z.object({op: z.literal('pull-to-refresh'), expect: expectSchema.optional()}).strict(),
  z.object({op: z.literal('ime-submit'), expect: expectSchema.optional()}).strict(),
  z.object({op: z.literal('back'), expect: expectSchema.optional()}).strict(),
  z.object({op: z.literal('hide-keyboard'), expect: expectSchema.optional()}).strict(),
]);
export type RecipeStep = z.infer<typeof recipeStepSchema>;

/** Stable hash of a step list (identifies "the same recipe" across reports). */
export const recipeHash = (steps: readonly unknown[]) => sha256Hex(JSON.stringify(steps)).slice(0, 32);

/** Flow v2 command for one recipe step: intent taps through the locator cache, never data text (`android/flow.ts` subset). */
export function recipeStepToFlowCommand(step: RecipeStep): Record<string, unknown> | string {
  const intent = (verb: string, t: ControlAddress) =>
    t.stableLabel ? `${verb} "${t.stableLabel}"` : `${verb} ${t.role} #${t.ordinal + 1} of ${t.ofRole} (${t.band})`;
  switch (step.op) {
    case 'tap': return {tapOn: {intent: intent('tap', step.target)}};
    case 'double-tap': return {doubleTapOn: {intent: intent('double tap', step.target)}};
    case 'long-press': return {longPressOn: {intent: intent('long press', step.target)}};
    case 'type': {
      const text = step.secretRef ? `{{secret:${step.secretRef.role}.${step.secretRef.field}}}` : step.text ?? '';
      return {typeInto: {text, into: {intent: intent('type into', step.target)}}};
    }
    case 'scroll': return {scroll: step.direction};
    case 'swipe': return {swipe: {direction: step.direction}};
    case 'pull-to-refresh': return {swipe: {direction: 'DOWN', from: 'top'}};
    case 'ime-submit': return {pressKey: 'ENTER'};
    case 'back': return {pressKey: 'BACK'};
    case 'hide-keyboard': return 'hideKeyboard';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Merge batches (worker → coordinator).
// ---------------------------------------------------------------------------------------------------------------

export const worldCellInputSchema = z.object({
  stateId: stateIdSchema,
  route: routeSchema,
  /** Text-free structural signature (route + role/band counts); survives a changing feed. */
  structureKey: z.string().max(80).optional(),
  untriedActions: z.number().int().min(0).max(10_000),
  /** Visits in this batch. */
  visits: z.number().int().min(1).max(100_000).default(1),
  seenAt: z.iso.datetime().optional(),
}).strict();
export type WorldCellInput = z.infer<typeof worldCellInputSchema>;

export const worldEdgeInputSchema = z.object({
  fromState: stateIdSchema,
  toState: stateIdSchema,
  actionKey: z.string().min(1).max(240),
  count: z.number().int().min(1).max(100_000).default(1),
  changed: z.boolean(),
}).strict();
export type WorldEdgeInput = z.infer<typeof worldEdgeInputSchema>;

/** Seam-compatible step (`ExploreStepAction`) as stored: labels clipped, secret text never kept. */
const storedStepActionSchema = z.object({kind: z.string().max(40)}).catchall(z.unknown());

export const worldRecipeInputSchema = z.object({
  stateId: stateIdSchema,
  route: routeSchema.optional(),
  steps: z.array(storedStepActionSchema).max(60),
  addressed: z.array(recipeStepSchema).max(60).optional(),
  /** A replay of this recipe on the batch's build: its outcome updates the recipe's success rate. */
  outcome: z.enum(['success', 'failure']).optional(),
}).strict();
export type WorldRecipeInput = z.infer<typeof worldRecipeInputSchema>;

export const worldMergeBatchSchema = z.object({
  platform: worldPlatformSchema,
  buildFamily: buildFamilySchema,
  buildId: buildIdSchema,
  cells: z.array(worldCellInputSchema).max(1000).default([]),
  edges: z.array(worldEdgeInputSchema).max(4000).default([]),
  recipes: z.array(worldRecipeInputSchema).max(300).default([]),
}).strict();
export type WorldMergeBatch = z.infer<typeof worldMergeBatchSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Pure merge and stale logic (the coordinator applies it under a per-key advisory lock).
// ---------------------------------------------------------------------------------------------------------------

export type StoredWorldCell = {
  stateId: string; route: string | null; structureKey: string | null; firstSeenAt: string; lastSeenAt: string;
  visits: number; untriedActions: number; stale: boolean; lastBuildId: string | null;
};
export type StoredWorldEdge = {fromState: string; toState: string; actionKey: string; count: number; changed: boolean; lastBuildId: string | null};
export type StoredWorldRecipe = {
  stateId: string; route: string | null; steps: unknown[]; addressed: RecipeStep[] | null; stepsHash: string; length: number;
  attempts: number; successes: number; verifiedAt: string | null; verifiedBuildId: string | null; stale: boolean;
};

const later = (a: string, b: string) => (Date.parse(a) >= Date.parse(b) ? a : b);
const earlier = (a: string, b: string) => (Date.parse(a) <= Date.parse(b) ? a : b);

/** A batch from a different build than the family's current one advances the family and stales the old cells. */
export function advanceBuild(current: string | null | undefined, incoming: string): {changed: boolean; buildId: string} {
  return {changed: (current ?? null) !== incoming, buildId: incoming};
}

/** Every cell not yet confirmed on `buildId` becomes stale (also every recipe not verified on it). */
export function staleForBuild<T extends {lastBuildId?: string | null; verifiedBuildId?: string | null; stale: boolean}>(rows: T[], buildId: string): T[] {
  return rows.map(r => {
    const confirmed = 'verifiedBuildId' in r ? r.verifiedBuildId === buildId : r.lastBuildId === buildId;
    return confirmed ? r : {...r, stale: true};
  });
}

/**
 * Merge one observed cell. `newEver`: never seen in this family. `newForBuild`: not yet confirmed on this build
 * (new, stale, or last confirmed on another build). Revisiting clears `stale`.
 */
export function mergeWorldCell(prev: StoredWorldCell | undefined, input: WorldCellInput, buildId: string, now: string):
  {cell: StoredWorldCell; newEver: boolean; newForBuild: boolean} {
  const seen = input.seenAt ?? now;
  if (!prev) {
    return {newEver: true, newForBuild: true, cell: {stateId: input.stateId, route: input.route, structureKey: input.structureKey ?? null, firstSeenAt: seen, lastSeenAt: seen,
      visits: input.visits, untriedActions: input.untriedActions, stale: false, lastBuildId: buildId}};
  }
  const newForBuild = prev.stale || prev.lastBuildId !== buildId;
  // The latest observation decides how much is left to try; an older batch arriving late does not undo newer progress.
  const fresher = Date.parse(seen) >= Date.parse(prev.lastSeenAt);
  return {newEver: false, newForBuild, cell: {
    stateId: prev.stateId,
    route: input.route ?? prev.route,
    structureKey: input.structureKey ?? prev.structureKey,
    firstSeenAt: earlier(prev.firstSeenAt, seen),
    lastSeenAt: later(prev.lastSeenAt, seen),
    visits: prev.visits + input.visits,
    untriedActions: fresher || newForBuild ? input.untriedActions : Math.min(prev.untriedActions, input.untriedActions),
    stale: false,
    lastBuildId: buildId,
  }};
}

export function mergeWorldEdge(prev: StoredWorldEdge | undefined, input: WorldEdgeInput, buildId: string): StoredWorldEdge {
  if (!prev) return {fromState: input.fromState, toState: input.toState, actionKey: input.actionKey, count: input.count, changed: input.changed, lastBuildId: buildId};
  return {...prev, count: prev.count + input.count, changed: prev.changed || input.changed, lastBuildId: buildId};
}

/** A recipe that failed at least twice and succeeds less than half the time is replaced by any new recipe. */
export const recipeFailing = (r: Pick<StoredWorldRecipe, 'attempts' | 'successes'>) => r.attempts >= 2 && r.successes / r.attempts < 0.5;
export const recipeSuccessRate = (r: Pick<StoredWorldRecipe, 'attempts' | 'successes'>) => (r.attempts ? r.successes / r.attempts : null);

/**
 * Merge one recipe report. The same step list (by hash) only updates its replay statistics; a different list replaces
 * the stored one when it is shorter, when the stored one is failing or stale, or when nothing is stored.
 */
export function mergeWorldRecipe(prev: StoredWorldRecipe | undefined, input: WorldRecipeInput, buildId: string, now: string):
  {recipe: StoredWorldRecipe; replaced: boolean} {
  const hash = recipeHash(input.addressed ?? input.steps);
  const success = input.outcome === 'success' ? 1 : 0, attempt = input.outcome ? 1 : 0;
  const fresh = (): StoredWorldRecipe => ({stateId: input.stateId, route: input.route ?? null, steps: input.steps, addressed: input.addressed ?? null, stepsHash: hash,
    length: input.steps.length, attempts: attempt, successes: success, verifiedAt: success ? now : null, verifiedBuildId: success ? buildId : null, stale: false});
  if (!prev) return {recipe: fresh(), replaced: true};
  if (prev.stepsHash === hash) {
    return {replaced: false, recipe: {...prev, route: input.route ?? prev.route, attempts: prev.attempts + attempt, successes: prev.successes + success,
      verifiedAt: success ? now : prev.verifiedAt, verifiedBuildId: success ? buildId : prev.verifiedBuildId,
      stale: success ? false : input.outcome === 'failure' ? true : prev.stale}};
  }
  // A failed replay of a different list never replaces a stored one.
  if (input.outcome === 'failure') return {recipe: prev, replaced: false};
  const better = input.steps.length < prev.length || recipeFailing(prev) || (prev.stale && input.outcome === 'success') || (!prev.addressed && !!input.addressed && input.steps.length <= prev.length);
  return better ? {recipe: fresh(), replaced: true} : {recipe: prev, replaced: false};
}

/** Frontier order: stale cells (must be re-confirmed) and cells with many untried actions first; ties by fewer visits. */
export function rankFrontier<T extends Pick<StoredWorldCell, 'stateId' | 'untriedActions' | 'stale' | 'visits'>>(cells: T[], limit = 50): T[] {
  const score = (c: T) => c.untriedActions + (c.stale ? 3 : 0);
  return cells.filter(c => c.untriedActions > 0 || c.stale)
    .sort((a, b) => score(b) - score(a) || a.visits - b.visits || a.stateId.localeCompare(b.stateId))
    .slice(0, limit);
}

/** Summary of one merge (returned to the worker and recorded as a job event). */
export type WorldMergeSummary = {
  buildChanged: boolean; staled: number; cells: number; newEver: string[]; newForBuild: string[]; edges: number; recipesReplaced: number; recipes: number;
};

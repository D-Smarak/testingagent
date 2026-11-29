import {fnv1a, normalizeText, sha256Hex, type CachedLocator, type CausalSignalWeights, type LiveCandidate} from '../../../../contracts/src/locator-cache.ts';
import {recipeStepToFlowCommand, type ControlAddress, type RecipeStep} from '../../../../contracts/src/world-graph.ts';
import {LocatorCacheClient, resolveIntent, type ResolveSource} from '../../shared/locator-cache.ts';
import type {DriverObservation, ExploreDriver, WorldRecipe} from './explore-driver.ts';
import {isDynamicContentLabel, minimizeTrace, normalizeRoute, type ExploreAction, type ExploreStepAction, type ExploreStepRecord, type ScreenSize} from './explore-graph.ts';
import {recordEntryRecipe, type EntryRecipe} from './explore-missions.ts';
import {storableStep} from './world-graph-remote.ts';

/**
 * W10 X2.2 — return by recipe.
 *
 *  1. `addressControl` names a control by role, screen band and list position, plus its label only when the label is
 *     app chrome (`isDynamicContentLabel` says it is not feed/product text). The address survives a feed whose texts
 *     and order change between runs.
 *  2. `buildRecipes` turns an explorer trace into the shortest replayable path to every reached cell: a shortest-path
 *     search over the trace's state-changing edges, each edge carrying the unchanged typing that preceded it in the
 *     same state; `minimizeTrace` covers cells the edge graph cannot reach from the start; `recordEntryRecipe` yields
 *     the route entry recipes for the used edges.
 *  3. `replayRecipe` executes a recipe through any `ExploreDriver` with no model call: each targeted step is located
 *     through `shared/locator-cache.ts` (`resolveIntent`, `allowModel: false`) against a fingerprint built from the
 *     address, then performed by the driver. It reports success or failure per step.
 */

const BAND_TOP = 0.16, BAND_BOTTOM = 0.85;
export function bandOf(center: [number, number], size: ScreenSize): ControlAddress['band'] {
  const h = Math.max(1, size.height);
  return center[1] < h * BAND_TOP ? 'top' : center[1] > h * BAND_BOTTOM ? 'bottom' : 'mid';
}

/** Reading order: rows (8 px buckets) top to bottom, then left to right. */
const readingOrder = (a: Pick<ExploreAction, 'center'>, b: Pick<ExploreAction, 'center'>) =>
  Math.round(a.center[1] / 8) - Math.round(b.center[1] / 8) || a.center[0] - b.center[0];

/** The first non-volatile label of a control (app chrome), or undefined for feed/product/user text. */
export function stableLabelOf(a: Pick<ExploreAction, 'label' | 'hint' | 'obscured' | 'kind'>): string | undefined {
  // A text field's label may be the typed value; its hint is the stable name.
  const order = a.kind === 'textField' ? [a.hint, a.label] : [a.label, a.hint];
  for (const raw of order) {
    const s = (raw ?? '').replace(/\s+/g, ' ').trim();
    if (!s || a.obscured && raw === a.label) continue;
    if (s.length > 80 || isDynamicContentLabel(s)) continue;
    return s;
  }
  return undefined;
}

const stableIdentifier = (id: string | undefined) => (id && id.length <= 120 && !/\d{2,}/.test(id) && !isDynamicContentLabel(id.replace(/[_-]+/g, ' ')) ? id : undefined);

const rectNormOf = (a: Pick<ExploreAction, 'box'>, size: ScreenSize): ControlAddress['rectNorm'] => {
  const w = Math.max(1, size.width), h = Math.max(1, size.height);
  return [a.box.left / w, a.box.top / h, (a.box.right - a.box.left) / w, (a.box.bottom - a.box.top) / h].map(v => Number(Math.max(-1, Math.min(2, v)).toFixed(4))) as ControlAddress['rectNorm'];
};

/** Same-role controls of a band, in reading order (the list the ordinal indexes). */
function sameRole(actions: ExploreAction[], kind: ExploreAction['kind'], band: ControlAddress['band'], size: ScreenSize) {
  return actions.filter(a => a.kind === kind && bandOf(a.center, size) === band).sort(readingOrder);
}

/** Address one control of a screen by role and list position (and chrome label / developer key when stable). */
export function addressControl(target: ExploreAction, screen: ExploreAction[], size: ScreenSize): ControlAddress {
  const band = bandOf(target.center, size);
  const list = sameRole(screen.some(a => a.id === target.id) ? screen : [...screen, target], target.kind, band, size);
  let ordinal = list.findIndex(a => a.id === target.id);
  if (ordinal < 0) ordinal = list.reduce((best, a, i) => (Math.hypot(a.center[0] - target.center[0], a.center[1] - target.center[1]) <
    Math.hypot(list[best].center[0] - target.center[0], list[best].center[1] - target.center[1]) ? i : best), 0);
  const stableLabel = stableLabelOf(target), identifier = stableIdentifier(target.identifier);
  return {role: target.kind, band, ordinal, ofRole: Math.max(1, list.length), ...(stableLabel ? {stableLabel} : {}), ...(identifier ? {identifier} : {}), rectNorm: rectNormOf(target, size)};
}

const tagOf = (role: string, band: string, ordinal: number) => `${role}#${ordinal}@${band}`;

/** Locator-cache candidates for a screen; the role/band/ordinal tag rides in `neighborText` (the neighbourhood signal). */
export function liveCandidates(actions: ExploreAction[], size: ScreenSize, opts: {rawText?: boolean} = {}): LiveCandidate[] {
  const ordinals = new Map<string, number>();
  for (const band of ['top', 'mid', 'bottom'] as const)
    for (const kind of ['textField', 'button', 'checkbox', 'tap'] as const)
      sameRole(actions, kind, band, size).forEach((a, i) => ordinals.set(a.id, i));
  return actions.map((a, index) => ({
    index, text: opts.rawText ? (a.kind === 'textField' ? a.hint || a.label : a.label || a.hint) : stableLabelOf(a) ?? '', role: a.kind, label: '', identifier: stableIdentifier(a.identifier) ?? '',
    rect: [a.box.left, a.box.top, a.box.right - a.box.left, a.box.bottom - a.box.top],
    neighborText: tagOf(a.kind, bandOf(a.center, size), ordinals.get(a.id) ?? 0), enabled: a.enabled, editable: a.kind === 'textField',
  }));
}

/** Weights for an address: chrome labels lead when present; otherwise role + position tag (feed text never scores). */
export function addressWeights(t: ControlAddress): CausalSignalWeights {
  return t.stableLabel
    ? {text: 0.45, role: 0.1, label: 0, identifier: 0.05, position: 0.1, neighborhood: 0.3}
    : {text: 0, role: 0.3, label: 0, identifier: 0.05, position: 0.15, neighborhood: 0.5};
}

/** Cached-locator entry equivalent to an address (what the replay hands the locator cache). */
export function addressFingerprint(t: ControlAddress): CachedLocator {
  return {
    primary: {text: t.stableLabel ?? '', role: t.role, label: '', hint: '', identifier: t.identifier ?? '', rectNorm: t.rectNorm,
      neighborhoodHash: fnv1a(normalizeText(tagOf(t.role, t.band, t.ordinal)) + '|'), ancestorRoles: []},
    weights: addressWeights(t),
    alternatives: [],
  };
}

/** Text-free structural signature of a screen: route pattern + capped role/band counts (feed text never enters). */
export function structureKeyOf(route: string | null, actions: Pick<ExploreAction, 'kind' | 'center'>[], size: ScreenSize): string {
  const counts = new Map<string, number>();
  for (const a of actions) {
    const k = `${a.kind}@${bandOf(a.center, size)}`;
    counts.set(k, Math.min(4, (counts.get(k) ?? 0) + 1));
  }
  const sig = [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${k}=${n}`).join(',');
  return sha256Hex(normalizeRoute(route) + '|' + sig).slice(0, 24);
}

// ---------------------------------------------------------------------------------------------------------------
// Recipe building.
// ---------------------------------------------------------------------------------------------------------------

/** A trace record with what the replay needs, captured at record time from the screen the step acted on. */
export type AddressedRecord = ExploreStepRecord & {
  address?: ControlAddress;
  /** Typed secret: the reference to resolve at replay (never the value). */
  secretRef?: {role: string; field: 'email' | 'password' | 'phone' | 'username' | 'identifier'};
  toStructureKey?: string;
};

/** Annotate a record with the target's address (from the screen before the step) and the structure of the screen after. */
export function annotateStep(rec: ExploreStepRecord, before: ExploreAction[], size: ScreenSize, after?: {route: string | null; actions: ExploreAction[]},
  secretRef?: AddressedRecord['secretRef']): AddressedRecord {
  const a = rec.action;
  const target = 'actionId' in a ? before.find(x => x.id === a.actionId) : undefined;
  return {...rec, ...(target ? {address: addressControl(target, before, size)} : {}), ...(secretRef ? {secretRef} : {}),
    ...(after ? {toStructureKey: structureKeyOf(after.route, after.actions, size)} : {})};
}

/** One trace step as a role/position recipe step, or undefined when it cannot be replayed without data text. */
export function toRecipeStep(rec: AddressedRecord): RecipeStep | undefined {
  const a = rec.action;
  switch (a.kind) {
    case 'tap': case 'double-tap': case 'long-press':
      return rec.address ? {op: a.kind, target: rec.address} : undefined;
    case 'type':
      if (!rec.address) return undefined;
      if (a.isSecret) return rec.secretRef ? {op: 'type', target: rec.address, secretRef: rec.secretRef} : undefined;
      return {op: 'type', target: rec.address, text: a.text.slice(0, 200)};
    case 'scroll': return {op: 'scroll', direction: a.direction};
    case 'swipe': return {op: 'swipe', direction: a.direction};
    case 'pull-to-refresh': return {op: 'pull-to-refresh'};
    case 'ime-submit': return {op: 'ime-submit'};
    case 'back': return (a.count ?? 1) === 1 ? {op: 'back'} : undefined;
    case 'hide-keyboard': return {op: 'hide-keyboard'};
    case 'open-link': case 'relaunch': return undefined;
  }
}

type Edge = {from: string; to: string; recs: AddressedRecord[]};

/** Shortest-path recipes (fewest steps) from the run's start state to every state the trace reached. */
export function buildRecipes(trace: AddressedRecord[], opts: {startState?: string; maxSteps?: number} = {}): {recipes: WorldRecipe[]; entryRecipes: EntryRecipe[]; unreachable: string[]} {
  const maxSteps = opts.maxSteps ?? 40;
  const start = opts.startState ?? trace[0]?.fromState;
  if (!start) return {recipes: [], entryRecipes: [], unreachable: []};
  // Edges: each state change, carrying the unchanged typing done in the same state just before it.
  const best = new Map<string, Edge>();
  let typing: AddressedRecord[] = [];
  // Navigation stack of states since the last relaunch. A transition to a state already on the stack is a return
  // (Back, Save, Close, a tab already open...): it depends on history, so it is never composed into another path.
  let stack: string[] = [start];
  const sameField = (a: AddressedRecord, b: AddressedRecord) => !!a.address && !!b.address && JSON.stringify(a.address) === JSON.stringify(b.address);
  for (const rec of trace) {
    if (rec.action.kind === 'relaunch') { typing = []; stack = [rec.toState]; continue; }
    const moved = rec.changed && rec.fromState !== rec.toState;
    if (!moved) {
      if (rec.action.kind === 'type' || rec.action.kind === 'hide-keyboard') {
        const kept = typing.length && typing[0].fromState === rec.fromState ? typing.filter(t => !(rec.action.kind === 'type' && sameField(t, rec))) : [];
        typing = [...kept, rec];
      }
      continue;
    }
    const pre = typing.length && typing[0].fromState === rec.fromState ? typing : [];
    typing = [];
    const ancestor = stack.indexOf(rec.toState);
    if (ancestor >= 0) { stack = stack.slice(0, ancestor + 1); continue; }
    stack.push(rec.toState);
    const recs = [...pre, rec];
    const k = `${rec.fromState}\u0000${rec.toState}`;
    const prev = best.get(k);
    const replayable = (rs: AddressedRecord[]) => rs.every(r => !!toRecipeStep(r));
    if (!prev || (replayable(recs) && !replayable(prev.recs)) || (replayable(recs) === replayable(prev.recs) && recs.length < prev.recs.length))
      best.set(k, {from: rec.fromState, to: rec.toState, recs});
  }
  const out = new Map<string, Edge[]>();
  for (const e of best.values()) out.set(e.from, [...(out.get(e.from) ?? []), e]);
  // Dijkstra on step count (graphs are small: one run's states).
  const dist = new Map<string, number>([[start, 0]]), via = new Map<string, Edge>();
  const open = new Set([start]);
  while (open.size) {
    const u = [...open].reduce((m, s) => (dist.get(s)! < dist.get(m)! ? s : m));
    open.delete(u);
    for (const e of out.get(u) ?? []) {
      const d = dist.get(u)! + e.recs.length;
      if (d <= maxSteps && d < (dist.get(e.to) ?? Infinity)) { dist.set(e.to, d); via.set(e.to, e); open.add(e.to); }
    }
  }
  const reached = new Map<string, AddressedRecord>();
  trace.forEach(r => { if (!reached.has(r.toState)) reached.set(r.toState, r); });
  const recipes: WorldRecipe[] = [], entryRecipes: EntryRecipe[] = [], unreachable: string[] = [];
  for (const [state, firstRec] of reached) {
    if (state === start) continue;
    let path: AddressedRecord[] | undefined;
    if (via.has(state)) {
      path = [];
      for (let s = state; s !== start;) { const e = via.get(s)!; path.unshift(...e.recs); s = e.from; }
    } else {
      // Not reachable over the edge graph from the start (e.g. reached only after a recovery): minimized prefix.
      const idx = trace.indexOf(firstRec as AddressedRecord);
      const min = minimizeTrace(trace, idx) as AddressedRecord[];
      if (min.length && min.length <= maxSteps && min[0].fromState === start && min.at(-1)!.toState === state) path = min;
    }
    if (!path) { unreachable.push(state); continue; }
    for (const r of path) if (r.changed && r.fromRoute !== r.toRoute) recordEntryRecipe(entryRecipes, r.fromRoute, r.toRoute, r.action);
    const steps = path.map(r => r.action);
    const addressed = path.map(toRecipeStep);
    const last = path.at(-1)!;
    const complete = addressed.every(Boolean);
    // Every route-changing step checks where it landed (a swallowed tap must not let the next positional step act on
    // the wrong screen); the last step also checks the structure of the target cell.
    const recipeSteps = complete ? (addressed as RecipeStep[]).map((s, i) => (i === addressed.length - 1
      ? {...s, expect: {route: normalizeRoute(last.toRoute), ...(last.toStructureKey ? {structureKey: last.toStructureKey} : {})}}
      : normalizeRoute(path![i].fromRoute) !== normalizeRoute(path![i].toRoute) ? {...s, expect: {route: normalizeRoute(path![i].toRoute)}} : s)) : undefined;
    recipes.push({stateId: state, route: last.toRoute, steps: steps.map(storableStep), ...(recipeSteps ? {addressed: recipeSteps} : {})});
  }
  return {recipes, entryRecipes, unreachable};
}

/** Flow v2 commands for an addressed recipe (for the replay export; generated flows stay quarantined). */
export const recipeToFlowCommands = (steps: RecipeStep[]) => steps.map(recipeStepToFlowCommand);

// ---------------------------------------------------------------------------------------------------------------
// Replay: no model call; the locator cache scores live candidates against the address fingerprint.
// ---------------------------------------------------------------------------------------------------------------

/** In-memory locator cache for one replay: `lookup` answers with the current step's address fingerprint. */
class AddressCache extends LocatorCacheClient {
  entry: CachedLocator | null = null;
  outcomes: string[] = [];
  constructor() { super({id: 'replay', fence: 'replay'}, 'flutter', 'world-recipe'); }
  override async lookup() { return this.entry ? {...this.entry, intent: 'recipe', branch: 'default'} : null; }
  override async record(_hash: string, body: Record<string, unknown>) { this.outcomes.push(String(body.outcome ?? '')); }
}

export type ReplayStepReport = {index: number; op: RecipeStep['op']; ok: boolean; source: ResolveSource | 'direct'; reason: string; ms: number};
export type ReplayReport = {
  ok: boolean; failedAt: number | null; modelCalls: 0; steps: ReplayStepReport[];
  reached: {route: string | null; stateId: string; structureKey: string};
  expected?: {route?: string; structureKey?: string};
};

export type ReplayOptions = {
  /** Relaunch the app first (recipes start from the launch state). Default true. */
  relaunch?: boolean;
  /** Resolve a typed secret reference at run time (value never logged or returned). */
  secret?: (ref: NonNullable<AddressedRecord['secretRef']>) => Promise<string | undefined>;
  /** Called once after a locate miss before re-observing (smart settle). */
  settle?: (timeoutMs: number) => Promise<unknown>;
  settleTimeoutMs?: number;
  signal?: AbortSignal;
  /** Ablation arm only: expose raw label text (feed text included) to the locator, as a text-selector replay sees it. */
  rawCandidateText?: boolean;
};

const expectMet = (want: {route?: string; structureKey?: string} | undefined, obs: DriverObservation) => {
  if (!want) return true;
  if (want.route && normalizeRoute(obs.route) !== want.route) return false;
  if (want.structureKey && structureKeyOf(obs.route, obs.actions, obs.screen) !== want.structureKey) return false;
  return true;
};

/**
 * Default smart settle: re-observe until two consecutive observations show the same state (the screen stopped
 * changing), at most 4 observations or `timeoutMs` of driver time.
 */
export async function settleByObservation(driver: ExploreDriver, timeoutMs: number, signal?: AbortSignal) {
  let prev = await driver.observe(signal);
  const t0 = prev.atMs;
  for (let i = 0; i < 3; i++) {
    const next = await driver.observe(signal);
    if (next.stateId === prev.stateId || next.atMs - t0 > timeoutMs) return next;
    prev = next;
  }
  return prev;
}

export async function replayRecipe(driver: ExploreDriver, recipe: Pick<WorldRecipe, 'addressed'>, opts: ReplayOptions = {}): Promise<ReplayReport> {
  const steps = recipe.addressed ?? [];
  const reports: ReplayStepReport[] = [];
  const cache = new AddressCache();
  const settle = opts.settle ?? ((ms: number) => settleByObservation(driver, ms, opts.signal));
  const want = steps.at(-1)?.expect;
  const finish = async (ok: boolean, failedAt: number | null): Promise<ReplayReport> => {
    const obs = await driver.observe(opts.signal);
    return {ok, failedAt, modelCalls: 0, steps: reports, reached: {route: obs.route, stateId: obs.stateId, structureKey: structureKeyOf(obs.route, obs.actions, obs.screen)}, expected: want};
  };
  if (!steps.length) {
    reports.push({index: 0, op: 'tap', ok: false, source: 'direct', reason: 'recipe has no addressed steps', ms: 0});
    return finish(false, 0);
  }

  /** Locate (targeted steps) and perform one step. `stateBefore` is the screen it acted on. */
  const perform = async (step: RecipeStep): Promise<{ok: boolean; source: ReplayStepReport['source']; reason: string; stateBefore: string; routeBefore: string}> => {
    let action: ExploreStepAction, target: ExploreAction | undefined, source: ReplayStepReport['source'] = 'direct', reason = 'direct', stateBefore = '', routeBefore = '';
    if ('target' in step) {
      let last: DriverObservation | undefined;
      cache.entry = addressFingerprint(step.target);
      const intent = recipeStepToFlowCommand(step);
      const res = await resolveIntent({
        client: cache, allowModel: false, settleTimeoutMs: opts.settleTimeoutMs ?? 1500, settle, signal: opts.signal,
        intent: typeof intent === 'string' ? intent : JSON.stringify(intent).slice(0, 300),
        observe: async () => {
          last = await driver.observe(opts.signal);
          return {candidates: liveCandidates(last.actions, last.screen, {rawText: opts.rawCandidateText}), viewport: {width: last.screen.width, height: last.screen.height}, route: last.route};
        },
      });
      source = res.source;
      reason = res.reason;
      stateBefore = last?.stateId ?? '';
      routeBefore = normalizeRoute(last?.route);
      target = res.index === null ? undefined : last?.actions[res.index];
      if (!target) return {ok: false, source, reason: `control not located: ${res.reason}`, stateBefore, routeBefore};
      const base = {actionId: target.id, label: target.label, center: target.center, ...(target.selector ? {selector: target.selector} : {})};
      if (step.op === 'type') {
        const text = step.secretRef ? await opts.secret?.(step.secretRef) : step.text;
        if (text === undefined) return {ok: false, source, reason: 'no value for the typed field (secret unavailable)', stateBefore, routeBefore};
        action = {kind: 'type', ...base, text, ...(step.secretRef ? {isSecret: true, redactedText: '[REDACTED]'} : {})};
      } else action = {kind: step.op, ...base};
    } else {
      const o = await driver.observe(opts.signal);
      stateBefore = o.stateId;
      routeBefore = normalizeRoute(o.route);
      action = step.op === 'scroll' ? {kind: 'scroll', direction: step.direction} : step.op === 'swipe' ? {kind: 'swipe', direction: step.direction}
        : step.op === 'back' ? {kind: 'back'} : {kind: step.op};
    }
    const r = await driver.act(action, target, opts.signal);
    if (!r.performed) return {ok: false, source, reason: `driver did not perform: ${r.reason ?? 'unknown'}`, stateBefore, routeBefore};
    if (r.leftApp) return {ok: false, source, reason: 'left the app', stateBefore, routeBefore};
    return {ok: true, source, reason, stateBefore, routeBefore};
  };
  const isTap = (s: RecipeStep) => s.op === 'tap' || s.op === 'double-tap' || s.op === 'long-press';
  /**
   * A tap the app swallowed (nothing changed) is re-performed once: when the next step cannot be located, or the final
   * expectation fails, while the screen is still the one the tap acted on. Bounded to one retry per step.
   */
  const swallowed = async (prev: {step: RecipeStep; stateBefore: string; routeBefore: string} | undefined) => {
    // Never re-tap a toggle: a second tap would undo the first.
    if (!prev || !isTap(prev.step) || ('target' in prev.step && prev.step.target.role === 'checkbox')) return false;
    const obs = await driver.observe(opts.signal);
    return obs.stateId === prev.stateBefore || normalizeRoute(obs.route) === prev.routeBefore;
  };

  if (opts.relaunch !== false) await driver.relaunch(opts.signal);
  let prev: {step: RecipeStep; stateBefore: string; routeBefore: string; index: number} | undefined;
  for (const [index, step] of steps.entries()) {
    const t0 = performance.now();
    let r = await perform(step);
    let retried = false;
    if (!r.ok && /not located/.test(r.reason) && (await swallowed(prev))) {
      const again = await perform(prev!.step);
      retried = true;
      if (again.ok) r = await perform(step);
    }
    if (r.ok && step.expect && index < steps.length - 1) {
      let obs = await driver.observe(opts.signal);
      if (!expectMet(step.expect, obs) && !retried && (await swallowed({step, stateBefore: r.stateBefore, routeBefore: r.routeBefore}))) {
        retried = true;
        const again = await perform(step);
        if (again.ok) obs = await driver.observe(opts.signal);
      }
      if (!expectMet(step.expect, obs)) r = {...r, ok: false, reason: `expected ${JSON.stringify(step.expect)}, reached ${normalizeRoute(obs.route)}`};
    }
    reports.push({index, op: step.op, ok: r.ok, source: r.source, reason: retried ? `${r.reason} (re-tapped once: screen unchanged)` : r.reason, ms: Math.round(performance.now() - t0)});
    if (!r.ok) return finish(false, index);
    prev = {step, stateBefore: r.stateBefore, routeBefore: r.routeBefore, index};
  }
  let end = await driver.observe(opts.signal);
  if (!expectMet(want, end)) {
    // The target screen may still be rendering its lists: one settle, then look again.
    await settle(opts.settleTimeoutMs ?? 1500).catch(() => undefined);
    end = await driver.observe(opts.signal);
  }
  if (!expectMet(want, end) && (await swallowed(prev))) {
    const again = await perform(prev!.step);
    if (again.ok) end = await driver.observe(opts.signal);
    reports[reports.length - 1] = {...reports[reports.length - 1], reason: reports[reports.length - 1].reason + ' (re-tapped once: screen unchanged)'};
  }
  if (!expectMet(want, end)) {
    const reachedKey = structureKeyOf(end.route, end.actions, end.screen);
    reports[reports.length - 1] = {...reports[reports.length - 1], ok: false, reason: `arrived at ${normalizeRoute(end.route)} (${reachedKey}), expected ${want?.route} (${want?.structureKey ?? 'any'})`};
    return finish(false, steps.length - 1);
  }
  return finish(true, null);
}

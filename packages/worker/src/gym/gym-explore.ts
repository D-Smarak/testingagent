/**
 * W10 X1.1 — a minimal exploration loop over any `ExploreDriver` and the `ExplorePlugins` from `resolvePlugins`.
 *
 * It imitates today's rule policy in `explore.ts` (which it does not edit or import): an optional sign-in bootstrap
 * that does not count toward `maxSteps`, then per step observe → `ScreenGraph.observe` → `ScreenGraph.pickRuleAction`
 * (untried controls on this screen first, in rule priority; hide the keyboard; scroll once; BFS toward a frontier;
 * back; relaunch after a long stall) → act → observe → record the transition. A spinner on a new screen is re-checked
 * after 5.1 s, a screenshot is taken on each new route, and a lost foreground is recovered by relaunching.
 *
 * The plug-ins hook in where the real loop will: the ranker may reorder the rule pick and the untried controls (L2),
 * choose input text (L3); the world graph records cells, edges and recipes; the reward sink receives independent
 * observations; the human model places taps and adds think and typing time; checks see observations and act results.
 * With the `m9-baseline` plug-ins every hook is a no-op and the loop is the plain rule policy.
 */
import type {CheckFinding, DriverActResult, DriverObservation, ExplorePlugins, RankLevel, RewardObservation} from '../engines/flutter/explore-driver.ts';
import type {GymBootstrapStep} from './shape-model.ts';
import type {PlainAgentStats} from '../engines/flutter/plain-agent.ts';
import {normalizeRoute, ruleTextForField, ScreenGraph, type ExploreAction, type ExploreStepAction} from '../engines/flutter/explore-graph.ts';
import {frontierHop, l1KeyFor, l2KeyFor, RULE_LEAVES_SCREEN} from '../engines/flutter/explore-w10.ts';
import {routeInRegion} from '../../../contracts/src/campaigns.ts';

export type BootstrapStep = GymBootstrapStep;

export type LoopOptions = {
  maxSteps: number;
  /** Slot budget in driver time (simulated ms in the gym), bootstrap included. */
  budgetMs: number;
  seed: number;
  creds?: {email?: string; password?: string; phone?: string};
  sampleInputs?: string[];
  /** Controls whose label matches are never offered to the policy (the project's `denyActionPattern`). */
  denyPattern?: RegExp;
  /** Sign-in recipe run before exploring (the project's `authSteps`); it does not count toward `maxSteps`. */
  bootstrap?: BootstrapStep[];
  /** Simulated or real waiting, for think time and the spinner re-check. */
  idle?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** Keep a compact per-step trace in the result (off by default for speed). */
  keepTrace?: boolean;
  /**
   * Feature area to start in after the bootstrap (an L0 campaign slot): the loop jumps there with `driver.navigate`,
   * which pays nothing in the reward ledger. Unknown or gated routes are ignored.
   */
  startRoute?: string;
  /**
   * Keep the cells (screen states) seen, split into the sign-in bootstrap and the explorer's own phase (from the
   * campaign jump on). Campaign duplicate-visit measurement (bar M5) counts the explore phase.
   */
  keepCells?: boolean;
  /** Keep, per finding signature, the action path from the last app launch to the finding (clean-room replay input). */
  keepFindingPaths?: boolean;
  /**
   * X5.4 campaign fence: the map regions of this slot's frontier part (`feed`, `feed/post`). After `startRoute`, an
   * action that leaves every region is followed by a jump back to `startRoute`, so explorers of one campaign stay in
   * their own parts. The fence lifts after `fenceMaxReturns` jumps or when a jump fails.
   */
  fence?: readonly string[];
  fenceMaxReturns?: number;
};

export type LoopStep = {step: number; fromRoute: string; action: string; toRoute: string; changed: boolean; atMs: number};

export type LoopResult = {
  steps: number;
  bootstrapSteps: number;
  startedAtMs: number;
  endedAtMs: number;
  elapsedMs: number;
  /** Routes the explorer observed (normalised), in first-seen order. */
  routes: string[];
  states: number;
  findings: CheckFinding[];
  reward: number;
  relaunches: number;
  leftApp: number;
  noChange: number;
  apiOps: string[];
  /** The model-driven stops come from the plain-agent arm (X7.4); the rule loop stops on steps, budget or abort. */
  stopReason: 'steps' | 'budget' | 'aborted' | 'model-calls' | 'model-failing' | 'model-unavailable';
  trace?: LoopStep[];
  /** W10 levels that acted in this run (decisions they changed); present only with a ledger that credits the ranker. */
  levelUse?: {l1Hops: number; l2Overrides: number; l3Inputs: number};
  /** Model use of the plain-agent arm (X7.4): prompt version, calls, answer outcomes. */
  plainAgent?: PlainAgentStats;
  /** With a `fence`: jumps back into the slot's regions. */
  fenceReturns?: number;
  /** With `keepCells`: distinct cells seen during the bootstrap and during the explore phase, in first-seen order. */
  cells?: {bootstrap: string[]; explore: string[]};
  /** With `keepFindingPaths`: the action path from the last launch to each finding, by signature. */
  findingPaths?: Record<string, ExploreStepAction[]>;
};

const actionKeyOf = (action: ExploreStepAction, actions: ExploreAction[]) =>
  'actionId' in action ? (actions.find((a) => a.id === action.actionId)?.controlKey ?? `${action.kind}:${action.label}`)
    : action.kind === 'scroll' ? `scroll:${action.direction}` : action.kind;
const labelOf = (action: ExploreStepAction) => ('label' in action ? action.label : action.kind === 'open-link' ? action.url : action.kind);

export async function runExploreLoop(plugins: ExplorePlugins, opts: LoopOptions): Promise<LoopResult> {
  const {driver, world, ranker, reward, human, checks} = plugins;
  const graph = new ScreenGraph();
  const idle = opts.idle ?? (async () => {});
  const findings: CheckFinding[] = [];
  const findingKeys = new Set<string>();
  const apiOps = new Set<string>();
  const routesSeen = new Set<string>();
  const spinnerRechecked = new Set<string>();
  const trace: LoopStep[] = [];
  let path: ExploreStepAction[] = [];
  let step = 0, bootstrapSteps = 0, relaunches = 0, leftApp = 0, noChange = 0;
  let stopReason: LoopResult['stopReason'] = 'steps';
  // W10: a ledger that credits the ranker itself gets the step's ranking keys and the driver clock on every event;
  // the loop then never calls `ranker.credit` (no double credit). With the no-op sink this is all inert.
  const ownsCredit = Boolean(reward.creditsRanker);
  let stepKeys: Partial<Record<RankLevel, string>> = {};
  let clock = 0;
  const levelUse = {l1Hops: 0, l2Overrides: 0, l3Inputs: 0};
  let lastL3Key: string | undefined;
  let headingTo: string | undefined;
  let phase: 'bootstrap' | 'explore' = 'bootstrap';
  const cells = {bootstrap: new Set<string>(), explore: new Set<string>()};
  const findingPaths: Record<string, ExploreStepAction[]> = {};
  // Replay prefix for finding paths, so each path replays from a clean install: the sign-in (a relaunch keeps the
  // session, a clean room does not) and the campaign jump, both of which `path` drops. Only finding paths use it
  // (recipes keep today's behaviour).
  let replayPrefix: ExploreStepAction[] = [];
  let signInPath: ExploreStepAction[] = [];
  let fenceOn = Boolean(opts.fence?.length && opts.startRoute), fenceReturns = 0;
  // Controls that already led out of the fence (a tab, a menu entry): not offered again while the fence holds.
  const fenceExits = new Set<string>();
  const exitKey = (a: {kind: string; label: string}) => `${a.kind}|${a.label}`;

  const emit = (e: RewardObservation) => reward.observe(ownsCredit ? {...e, atMs: e.atMs ?? clock, creditKeys: {...stepKeys, ...e.creditKeys}} : e);
  const addFindings = (fs: CheckFinding[], pathToFinding: readonly ExploreStepAction[] = [...replayPrefix, ...path]) => {
    let fresh = 0;
    for (const f of fs) {
      if (findingKeys.has(f.signature)) continue;
      findingKeys.add(f.signature);
      findings.push(f);
      if (opts.keepFindingPaths) findingPaths[f.signature] = [...pathToFinding];
      fresh++;
      emit({kind: 'candidate-finding-e0', step: f.step, source: 'check', key: f.signature});
    }
    return fresh;
  };
  const filtered = (obs: DriverObservation): DriverObservation => {
    const deny = opts.denyPattern ? obs.actions.filter((a) => !opts.denyPattern!.test(a.label || a.hint || '')) : obs.actions;
    const fenced = fenceOn && fenceExits.size ? deny.filter((a) => !fenceExits.has(exitKey(a))) : deny;
    return fenced === obs.actions ? obs : {...obs, actions: fenced};
  };

  /** Observe, recover a lost foreground, re-check spinners, and run observation checks. */
  const look = async (idx = Math.max(0, step - 1)): Promise<DriverObservation> => {
    let obs = filtered(await driver.observe(opts.signal));
    clock = obs.atMs;
    if (!obs.foreground) {
      await driver.relaunch(opts.signal);
      relaunches++;
      path = [];
      replayPrefix = [...signInPath];
      obs = filtered(await driver.observe(opts.signal));
      clock = obs.atMs;
    }
    addFindings(checks.observation(obs, idx));
    if (obs.uiHealth?.spinners && !spinnerRechecked.has(obs.stateId)) {
      spinnerRechecked.add(obs.stateId);
      await idle(5100);
      obs = filtered(await driver.observe(opts.signal));
      clock = obs.atMs;
      addFindings(checks.observation(obs, idx));
    }
    return obs;
  };

  const record = (obs: DriverObservation, idx = step) => {
    const route = normalizeRoute(obs.route);
    const {isNewState, isNewRoute, node} = graph.observe(route, obs.stateId, obs.actions, Boolean(obs.keyboardShown), step);
    const untried = node.actionKeys.filter((k) => !node.triedActionKeys.has(k)).length;
    world.recordCell({stateId: obs.stateId, route, untriedActions: untried});
    if (opts.keepCells) cells[phase].add(obs.stateId);
    if (isNewState) { emit({kind: 'new-cell', step: idx, source: 'semantics', key: obs.stateId}); world.recordRecipe({stateId: obs.stateId, steps: [...path]}); }
    if (!routesSeen.has(route)) { routesSeen.add(route); emit({kind: 'new-route-run', step: idx, source: 'route-log', key: route, via: 'tap'}); }
    return {route, isNewRoute, isNewState};
  };

  /** Perform one action; returns the observation after it. */
  const perform = async (before: DriverObservation, action: ExploreStepAction, target: ExploreAction | undefined, counted: boolean): Promise<DriverObservation> => {
    const index = step;
    // Reward steps: bootstrap steps get their own (negative) indices so their discoveries never credit step 0's keys.
    const rIdx = counted ? index : -2 - bootstrapSteps;
    if (ownsCredit) {
      stepKeys = counted ? {
        L2: l2KeyFor(normalizeRoute(before.route), action, target),
        ...(lastL3Key ? {L3: lastL3Key} : {}),
        ...(human.lastBehaviourKey ? {L4: human.lastBehaviourKey} : {}),
        ...(headingTo ? {L1: headingTo} : {}),
      } : {};
    }
    let result: DriverActResult;
    if (action.kind === 'relaunch') {
      await driver.relaunch(opts.signal);
      relaunches++;
      path = [];
      replayPrefix = [...signInPath];
      result = {performed: true, elapsedMs: 0};
    } else {
      result = await driver.act(action, target, opts.signal);
      path.push(action);
    }
    // The path that led to this action's own findings (a crash relaunches and clears `path` before they are added).
    const actPath = [...replayPrefix, ...path];
    clock = before.atMs + (result.elapsedMs ?? 0);
    if (result.leftApp) { leftApp++; emit({kind: 'left-app', step: rIdx, source: 'driver'}); }
    for (const op of result.apiOps ?? []) {
      const k = `${op.method} ${op.pathShape}`;
      if (!apiOps.has(k)) { apiOps.add(k); emit({kind: 'new-api-op-run', step: rIdx, source: 'network-tap', key: k}); }
    }
    if (counted) step++;
    else bootstrapSteps++;
    const findingsBefore = findings.length;
    const after = await look(ownsCredit ? rIdx : undefined);
    const fromRoute = normalizeRoute(before.route);
    const changed = after.route !== before.route || after.stateId !== before.stateId || Boolean(after.keyboardShown) !== Boolean(before.keyboardShown);
    const actionKey = actionKeyOf(action, before.actions);
    graph.recordTransition(before.stateId, after.stateId, fromRoute, actionKey, labelOf(action), action.kind, changed, index);
    world.recordEdge({fromState: before.stateId, toState: after.stateId, actionKey, changed});
    const totalBefore = reward.total();
    if (!changed) { noChange++; emit({kind: 'no-change', step: ownsCredit ? rIdx : index, source: 'driver', creditKeys: ownsCredit ? {} : {L2: actionKey}}); }
    addFindings(checks.act(action, result, before, after, ownsCredit ? rIdx : index), actPath);
    const {isNewRoute, isNewState} = record(after, ownsCredit ? rIdx : step);
    if (isNewRoute) await driver.screenshot(opts.signal);
    if (!ownsCredit) ranker.credit('L2', actionKey, reward.total() - totalBefore);
    human.afterAct?.({changed, newState: isNewState, newRoute: isNewRoute, newFindings: findings.length - findingsBefore, leftApp: Boolean(result.leftApp), elapsedMs: result.elapsedMs});
    if (headingTo && (!changed || normalizeRoute(after.route) === headingTo.slice('frontier:'.length))) headingTo = undefined;
    if (opts.keepTrace) trace.push({step: index, fromRoute, action: `${action.kind}:${labelOf(action)}`, toRoute: normalizeRoute(after.route), changed, atMs: after.atMs});
    return after;
  };

  const tapAction = (a: ExploreAction): ExploreStepAction => ({kind: 'tap', actionId: a.id, label: a.label, center: human.tapPoint(a.box, a.center), selector: a.selector});
  const typeAction = (a: ExploreAction, ctxStep: number, route: string, stateId: string): ExploreStepAction => {
    const chosen = ranker.chooseInput?.({route, stateId, step: ctxStep, seed: opts.seed}, a);
    if (chosen) { lastL3Key = chosen.inputClass; levelUse.l3Inputs++; }
    const value = chosen ? {text: chosen.text, isSecret: false} : ruleTextForField(a, {...opts.creds, sampleInputs: opts.sampleInputs, step: ctxStep});
    return {kind: 'type', actionId: a.id, label: a.label, center: human.tapPoint(a.box, a.center), text: value.text, isSecret: value.isSecret, selector: a.selector};
  };

  let cur = await look(ownsCredit ? -1 : undefined);
  const startedAtMs = cur.atMs;
  record(cur, ownsCredit ? -1 : step);
  const outOfTime = () => cur.atMs - startedAtMs >= opts.budgetMs;

  // Bootstrap (sign-in recipe), like the project's authSteps.
  for (const b of opts.bootstrap ?? []) {
    if (outOfTime() || opts.signal?.aborted) break;
    if (b.kind === 'hideKeyboard') { cur = await perform(cur, {kind: 'hide-keyboard'}, undefined, false); continue; }
    const want = (b.kind === 'tap' ? b.text : b.field).toLowerCase();
    const match = cur.actions.find((a) => (b.kind === 'type' ? a.kind === 'textField' : a.kind !== 'textField') && `${a.label} ${a.hint}`.toLowerCase().includes(want));
    if (!match) { if (b.kind === 'tap' && b.optional) continue; break; }
    const text = b.kind === 'type' ? b.text.replace('{{email}}', opts.creds?.email ?? '').replace('{{password}}', opts.creds?.password ?? '') : '';
    const action: ExploreStepAction = b.kind === 'tap' ? tapAction(match)
      : {kind: 'type', actionId: match.id, label: match.label, center: human.tapPoint(match.box, match.center), text, isSecret: /\{\{(?:email|password)\}\}/.test(b.text), selector: match.selector};
    cur = await perform(cur, action, match, false);
  }
  phase = 'explore';
  signInPath = [...path];
  if (opts.startRoute && driver.navigate && !outOfTime()) {
    const nav = await driver.navigate(opts.startRoute, opts.signal).catch(() => undefined);
    if (nav?.navigated) { replayPrefix = [...path, {kind: 'open-link', url: opts.startRoute}]; path = []; cur = await look(ownsCredit ? -1 : undefined); record(cur, ownsCredit ? -1 : step); }
  }

  while (step < opts.maxSteps) {
    if (opts.signal?.aborted) { stopReason = 'aborted'; break; }
    if (outOfTime()) { stopReason = 'budget'; break; }
    const route = normalizeRoute(cur.route);
    const pick = graph.pickRuleAction({stateId: cur.stateId, route, actions: cur.actions, screenHeight: cur.screen.height, imeShown: Boolean(cur.keyboardShown), step,
      creds: opts.creds, sampleInputs: opts.sampleInputs});
    let action = pick.action;
    let target = 'actionId' in action ? cur.actions.find((a) => a.id === (action as {actionId: string}).actionId) : undefined;
    lastL3Key = undefined;
    // L1: when the rule would leave this screen, the ranker may choose which frontier cell to head for.
    if (RULE_LEAVES_SCREEN.test(pick.reason)) {
      const hop = frontierHop(graph, cur.stateId, cur.actions, ranker);
      if (hop) {
        if (!('actionId' in pick.action) || pick.action.actionId !== hop.target.id) levelUse.l1Hops++;
        action = {...hop.action, center: human.tapPoint(hop.target.box, hop.target.center)};
        target = hop.target;
        headingTo = l1KeyFor(hop.cell);
      }
    }
    // L2: the ranker may reorder the rule pick and the other untried enabled controls on this screen.
    if (target && ranker.levels.includes('L2')) {
      const node = graph.states.get(cur.stateId);
      const candidates = [target, ...cur.actions.filter((a) => a !== target && a.enabled && !node?.triedActionKeys.has(a.controlKey))];
      const best = ranker.rankActions({route, stateId: cur.stateId, step, seed: opts.seed}, candidates)[0];
      if (best && best !== target) { target = best; action = best.kind === 'textField' ? typeAction(best, step, route, cur.stateId) : tapAction(best); levelUse.l2Overrides++; }
    }
    if (target && action === pick.action) {
      // Rule pick: let the human model place the touch and L3 choose the text.
      action = target.kind === 'textField' && action.kind === 'type' ? (ranker.chooseInput ? typeAction(target, step, route, cur.stateId) : {...action, center: human.tapPoint(target.box, target.center)})
        : action.kind === 'tap' ? {...action, center: human.tapPoint(target.box, target.center)} : action;
    }
    const think = human.thinkMs({labels: cur.labels.length});
    if (think > 0) await idle(think);
    if (action.kind === 'type') {
      const plan = human.typingPlan(action.text);
      const typingMs = plan.delaysMs.reduce((a, b) => a + b, 0);
      if (typingMs > 0) await idle(typingMs);
    }
    cur = await perform(cur, action, target, true);
    if (fenceOn && cur.foreground && driver.navigate && !outOfTime() && !opts.fence!.some((r) => routeInRegion(normalizeRoute(cur.route), r))) {
      const nav = fenceReturns < (opts.fenceMaxReturns ?? 1000) ? await driver.navigate(opts.startRoute!, opts.signal).catch(() => undefined) : undefined;
      if (nav?.navigated) {
        fenceReturns++;
        if (target) fenceExits.add(exitKey(target));
        replayPrefix = [...signInPath, {kind: 'open-link', url: opts.startRoute!}];
        path = [];
        cur = await look(ownsCredit ? -1 : undefined);
        record(cur, ownsCredit ? -1 : step);
      } else fenceOn = false;
    }
  }
  if (step >= opts.maxSteps) stopReason = 'steps';
  return {
    steps: step, bootstrapSteps, startedAtMs, endedAtMs: cur.atMs, elapsedMs: cur.atMs - startedAtMs, routes: [...routesSeen], states: graph.states.size,
    findings, reward: reward.total(), relaunches, leftApp, noChange, apiOps: [...apiOps], stopReason, ...(opts.keepTrace ? {trace} : {}),
    ...(ownsCredit ? {levelUse} : {}),
    ...(opts.fence?.length ? {fenceReturns} : {}),
    ...(opts.keepCells ? {cells: {bootstrap: [...cells.bootstrap], explore: [...cells.explore]}} : {}),
    ...(opts.keepFindingPaths ? {findingPaths} : {}),
  };
}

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
import type {CheckFinding, DriverActResult, DriverObservation, ExplorePlugins, RewardObservation} from '../engines/flutter/explore-driver.ts';
import type {GymBootstrapStep} from './shape-model.ts';
import {normalizeRoute, ruleTextForField, ScreenGraph, type ExploreAction, type ExploreStepAction} from '../engines/flutter/explore-graph.ts';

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
  stopReason: 'steps' | 'budget' | 'aborted';
  trace?: LoopStep[];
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

  const emit = (e: RewardObservation) => reward.observe(e);
  const addFindings = (fs: CheckFinding[]) => {
    let fresh = 0;
    for (const f of fs) {
      if (findingKeys.has(f.signature)) continue;
      findingKeys.add(f.signature);
      findings.push(f);
      fresh++;
      emit({kind: 'candidate-finding-e0', step: f.step, source: 'check', key: f.signature});
    }
    return fresh;
  };
  const filtered = (obs: DriverObservation): DriverObservation =>
    opts.denyPattern ? {...obs, actions: obs.actions.filter((a) => !opts.denyPattern!.test(a.label || a.hint || ''))} : obs;

  /** Observe, recover a lost foreground, re-check spinners, and run observation checks. */
  const look = async (): Promise<DriverObservation> => {
    let obs = filtered(await driver.observe(opts.signal));
    if (!obs.foreground) {
      await driver.relaunch(opts.signal);
      relaunches++;
      path = [];
      obs = filtered(await driver.observe(opts.signal));
    }
    addFindings(checks.observation(obs, Math.max(0, step - 1)));
    if (obs.uiHealth?.spinners && !spinnerRechecked.has(obs.stateId)) {
      spinnerRechecked.add(obs.stateId);
      await idle(5100);
      obs = filtered(await driver.observe(opts.signal));
      addFindings(checks.observation(obs, Math.max(0, step - 1)));
    }
    return obs;
  };

  const record = (obs: DriverObservation) => {
    const route = normalizeRoute(obs.route);
    const {isNewState, isNewRoute, node} = graph.observe(route, obs.stateId, obs.actions, Boolean(obs.keyboardShown), step);
    const untried = node.actionKeys.filter((k) => !node.triedActionKeys.has(k)).length;
    world.recordCell({stateId: obs.stateId, route, untriedActions: untried});
    if (isNewState) { emit({kind: 'new-cell', step, source: 'semantics', key: obs.stateId}); world.recordRecipe({stateId: obs.stateId, steps: [...path]}); }
    if (!routesSeen.has(route)) { routesSeen.add(route); emit({kind: 'new-route-run', step, source: 'route-log', key: route}); }
    return {route, isNewRoute};
  };

  /** Perform one action; returns the observation after it. */
  const perform = async (before: DriverObservation, action: ExploreStepAction, target: ExploreAction | undefined, counted: boolean): Promise<DriverObservation> => {
    const index = step;
    let result: DriverActResult;
    if (action.kind === 'relaunch') {
      await driver.relaunch(opts.signal);
      relaunches++;
      path = [];
      result = {performed: true, elapsedMs: 0};
    } else {
      result = await driver.act(action, target, opts.signal);
      path.push(action);
    }
    if (result.leftApp) { leftApp++; emit({kind: 'left-app', step: index, source: 'driver'}); }
    for (const op of result.apiOps ?? []) {
      const k = `${op.method} ${op.pathShape}`;
      if (!apiOps.has(k)) { apiOps.add(k); emit({kind: 'new-api-op-run', step: index, source: 'network-tap', key: k}); }
    }
    if (counted) step++;
    else bootstrapSteps++;
    const after = await look();
    const fromRoute = normalizeRoute(before.route);
    const changed = after.route !== before.route || after.stateId !== before.stateId || Boolean(after.keyboardShown) !== Boolean(before.keyboardShown);
    const actionKey = actionKeyOf(action, before.actions);
    graph.recordTransition(before.stateId, after.stateId, fromRoute, actionKey, labelOf(action), action.kind, changed, index);
    world.recordEdge({fromState: before.stateId, toState: after.stateId, actionKey, changed});
    const totalBefore = reward.total();
    if (!changed) { noChange++; emit({kind: 'no-change', step: index, source: 'driver', creditKeys: {L2: actionKey}}); }
    addFindings(checks.act(action, result, before, after, index));
    const {isNewRoute} = record(after);
    if (isNewRoute) await driver.screenshot(opts.signal);
    ranker.credit('L2', actionKey, reward.total() - totalBefore);
    if (opts.keepTrace) trace.push({step: index, fromRoute, action: `${action.kind}:${labelOf(action)}`, toRoute: normalizeRoute(after.route), changed, atMs: after.atMs});
    return after;
  };

  const tapAction = (a: ExploreAction): ExploreStepAction => ({kind: 'tap', actionId: a.id, label: a.label, center: human.tapPoint(a.box, a.center), selector: a.selector});
  const typeAction = (a: ExploreAction, ctxStep: number, route: string, stateId: string): ExploreStepAction => {
    const chosen = ranker.chooseInput?.({route, stateId, step: ctxStep, seed: opts.seed}, a);
    const value = chosen ? {text: chosen.text, isSecret: false} : ruleTextForField(a, {...opts.creds, sampleInputs: opts.sampleInputs, step: ctxStep});
    return {kind: 'type', actionId: a.id, label: a.label, center: human.tapPoint(a.box, a.center), text: value.text, isSecret: value.isSecret, selector: a.selector};
  };

  let cur = await look();
  const startedAtMs = cur.atMs;
  record(cur);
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

  while (step < opts.maxSteps) {
    if (opts.signal?.aborted) { stopReason = 'aborted'; break; }
    if (outOfTime()) { stopReason = 'budget'; break; }
    const route = normalizeRoute(cur.route);
    const pick = graph.pickRuleAction({stateId: cur.stateId, route, actions: cur.actions, screenHeight: cur.screen.height, imeShown: Boolean(cur.keyboardShown), step,
      creds: opts.creds, sampleInputs: opts.sampleInputs});
    let action = pick.action;
    let target = 'actionId' in action ? cur.actions.find((a) => a.id === (action as {actionId: string}).actionId) : undefined;
    // L2: the ranker may reorder the rule pick and the other untried enabled controls on this screen.
    if (target && ranker.levels.includes('L2')) {
      const node = graph.states.get(cur.stateId);
      const candidates = [target, ...cur.actions.filter((a) => a !== target && a.enabled && !node?.triedActionKeys.has(a.controlKey))];
      const best = ranker.rankActions({route, stateId: cur.stateId, step, seed: opts.seed}, candidates)[0];
      if (best && best !== target) { target = best; action = best.kind === 'textField' ? typeAction(best, step, route, cur.stateId) : tapAction(best); }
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
  }
  if (step >= opts.maxSteps) stopReason = 'steps';
  return {
    steps: step, bootstrapSteps, startedAtMs, endedAtMs: cur.atMs, elapsedMs: cur.atMs - startedAtMs, routes: [...routesSeen], states: graph.states.size,
    findings, reward: reward.total(), relaunches, leftApp, noChange, apiOps: [...apiOps], stopReason, ...(opts.keepTrace ? {trace} : {}),
  };
}

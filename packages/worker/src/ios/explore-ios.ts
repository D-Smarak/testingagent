import fs from 'node:fs';
import path from 'node:path';
import type {BridgeStepSnapshot, FlutterBridge} from '../android/flutter-bridge.ts';
import {abstractStateHash, extractBridgeActions, normalizeRoute, ScreenGraph, type ExploreAction, type ExploreStepAction} from '../engines/flutter/explore-graph.ts';
import {abstractActionKey, ActionValueLearner, BehaviourOptimizer, humanSwipePath, humanTapPoint, LearnStore, stepReward, type BehaviourParams, type StepOutcome} from '../engines/flutter/explore-learn.ts';
import {markStagingRefused, stagingForbiddenBoxes, stagingTouchPlan, type TapBox} from '../engines/flutter/explore-staging-tap.ts';
import {safeText as redact} from '../runtime.ts';
import {IosAppSession, type IosDeviceKind} from './session.ts';

/**
 * C6 iOS explorer: the Android explorer's screen graph, action extraction, rule frontier and deny list, driven
 * through the in-app companion (no XCUITest, no adb). Observation per step is one `stepSnapshot` RPC; screenshots
 * are taken only on new states; logs and frames are pulled incrementally. Action choice = rule frontier
 * candidates re-ranked by the persistent `ActionValueLearner`; pointer timing from `BehaviourOptimizer`.
 *
 * Safety: the session gates every call on the per-device grant; the deny pattern blocks destructive or
 * outward-facing controls (on staging-live it is extended — see `STAGING_EXTRA_DENY`). No credentials are typed:
 * text fields get synthetic values only.
 */
export const STAGING_EXTRA_DENY = 'purchase|buy|recharge|top ?up|gift|send|report|block|pay|subscribe|donate|invite|contact|follow|unfollow|comment|post|upload|confirm|like|bookmark|save|vote|join|start a live|go live';

/**
 * Where a tap-like step touches. On `staging-live`: the exact centre of the chosen control, or a skip with its reason
 * (the staging rules of `explore-staging-tap.ts`; W11: an off-centre human-model tap followed two real accounts on
 * Android). Elsewhere: the human-model point. Undefined for steps that touch no control.
 */
export function iosTouch(lane: 'staging-live' | 'qa-clone' | 'local', step: ExploreStepAction, action: ExploreAction | undefined, forbidden: readonly TapBox[],
  rand: () => number): {point: [number, number]} | {skip: string} | undefined {
  if (lane === 'staging-live') return stagingTouchPlan(step, action, forbidden);
  if (step.kind !== 'tap' && step.kind !== 'long-press' && step.kind !== 'type') return undefined;
  return {point: action ? humanTapPoint(action.box, action.center, rand) : step.center};
}

export type IosExploreOptions = {
  udid: string; bundleId: string; kind: IosDeviceKind;
  maxSteps: number; maxMinutes: number;
  denyActionPattern: string; lane: 'staging-live' | 'qa-clone' | 'local';
  outDir: string; learnFile: string; screenshotScale?: number; seed?: number;
  sampleInputs?: string[];
  /** D-42 (job runs): stops the loop and the app session when the job is cancelled or its lease is lost. */
  signal?: AbortSignal;
  /** D-42: minimum time per step (staging pacing, `iosStepFloorMs`); 0/absent = the behaviour optimizer's timing only. */
  minStepMs?: number;
};

type StepRecord = {
  step: number; atMs: number; route: string; stateId: string; action: ExploreStepAction; reason: string;
  learnedKey: string; learnedScore?: number; behaviour: BehaviourParams; outcome: StepOutcome; reward: number;
  rpc: number; observeMs: number; actMs: number;
};

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Deterministic PRNG so a run can be replayed with the same jitter (seed recorded in the summary). */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export async function exploreIos(opts: IosExploreOptions) {
  const seed = opts.seed ?? (Date.now() & 0xffffffff);
  const rand = mulberry32(seed);
  const deny = new RegExp(opts.lane === 'staging-live' ? `${opts.denyActionPattern}|${STAGING_EXTRA_DENY}` : opts.denyActionPattern, 'i');
  fs.mkdirSync(path.join(opts.outDir, 'screens'), {recursive: true});
  const stepsFile = fs.createWriteStream(path.join(opts.outDir, 'steps.jsonl'));
  const store = new LearnStore(opts.learnFile);
  const learner = new ActionValueLearner(store);
  const behaviour = new BehaviourOptimizer(store, rand);
  const graph = new ScreenGraph();
  const findings: {step: number; kind: string; route: string; detail: string}[] = [];
  const seenFindings = new Set<string>();
  const seenApiOps = new Set<string>();
  const screens: {stateId: string; route: string; file: string; step: number}[] = [];
  const started = Date.now();
  let logCursor = 0, frameCursor = 0, jank = 0, frames = 0, relaunches = 0;
  const staging = opts.lane === 'staging-live';
  /**
   * Staging lane, for the summary: controls the staging rules refused (counted once per state), steps skipped at the
   * last guard in `act`, and one sample per distinct kind and reason (bounded).
   */
  const stagingSkips = {refusedControls: 0, skippedSteps: 0, samples: [] as {kind: string; reason: string}[]};
  const noteStagingSkip = (kind: string, reason: string) => {
    if (stagingSkips.samples.length < 20 && !stagingSkips.samples.some(x => x.kind === kind && x.reason === reason)) stagingSkips.samples.push({kind, reason});
  };
  /** Set by `act` when its last guard skipped the step: nothing was touched, so no transition is recorded for it. */
  let actSkipped = false;

  const session = new IosAppSession(opts.udid, opts.bundleId, opts.kind, opts.signal);
  /** (Re)launch and wait until the router reports a route (splash finished) or 12 s pass. */
  const launch = async () => {
    const b = await session.start();
    const until = Date.now() + 12_000;
    while (Date.now() < until && !(await b.stepSnapshot().catch(() => undefined))?.route) await sleep(400);
    await sleep(800);
    return b;
  };
  let bridge: FlutterBridge = await launch();
  let lastRelaunchStep = -100;
  const info = await bridge.info();
  const finding = (step: number, kind: string, route: string, detail: string) => {
    const key = `${kind}|${normalizeRoute(route)}|${detail.slice(0, 80)}`;
    if (seenFindings.has(key)) return 0;
    seenFindings.add(key);
    findings.push({step, kind, route, detail: redact(detail).slice(0, 300)});
    return 1;
  };

  /** Pull new log lines and frame timings; returns new findings and API ops on this step. */
  const drain = async (step: number, route: string) => {
    let newFindings = 0, newApiOps = 0;
    const logs = await bridge.logs(logCursor);
    logCursor = logs.next;
    for (const line of logs.lines) {
      if (line.text.startsWith('TA_FLUTTER_ERROR')) newFindings += finding(step, 'flutter-error', route, line.text.slice(17));
      // nepo_perf / Dio log lines carry "METHOD /path"; keep only the operation shape, never ids or bodies.
      const op = /\b(GET|POST|PUT|PATCH|DELETE)\s+(?:https?:\/\/[^/\s]+)?(\/[A-Za-z0-9_\-/.]{1,120})/.exec(line.text);
      if (op) {
        const shape = `${op[1]} ${op[2].replace(/\/\d+(?=\/|$)/g, '/:id').replace(/\/[0-9a-f-]{16,}(?=\/|$)/gi, '/:id')}`;
        if (!seenApiOps.has(shape)) { seenApiOps.add(shape); newApiOps++; }
      }
    }
    const fr = await bridge.frames(frameCursor);
    frameCursor = fr.next;
    for (const f of fr.frames) { frames++; if (f.totalUs > 32_000) jank++; }
    return {newFindings, newApiOps};
  };

  const observe = async () => {
    const t = Date.now();
    const before = bridge.rpcCalls;
    const snap: BridgeStepSnapshot = await bridge.stepSnapshot({uiHealth: true});
    // Semantics rects are physical px; `viewport` is logical. The shared extractor works in physical px (as on Android).
    const dpr = snap.devicePixelRatio > 0 ? snap.devicePixelRatio : 1;
    const screen = {width: Math.round(snap.ime?.physicalWidth ?? snap.viewport.width * dpr), height: Math.round(snap.ime?.physicalHeight ?? snap.viewport.height * dpr)};
    const imeFrame = snap.ime?.shown ? {left: 0, top: screen.height - snap.ime.insetBottom, right: screen.width, bottom: screen.height} : undefined;
    const extracted = extractBridgeActions(snap, screen, deny, imeFrame);
    const route = snap.route ?? '(none)';
    const {stateId} = abstractStateHash(route, extracted.actions, Boolean(snap.ime?.shown), screen.height);
    // Staging lane: the boxes of the controls of this snapshot that are never touched there (denied, or no real text).
    const forbidden = staging ? stagingForbiddenBoxes(snap.nodes ?? [], deny) : [];
    return {snap, screen, extracted, forbidden, route, stateId, imeShown: Boolean(snap.ime?.shown), observeMs: Date.now() - t, rpc: bridge.rpcCalls - before};
  };

  const act = async (step: ExploreStepAction, action: ExploreAction | undefined, params: BehaviourParams, screen: {width: number; height: number}, forbidden: readonly TapBox[]) => {
    const touch = iosTouch(opts.lane, step, action, forbidden, rand);
    if (touch && 'skip' in touch) {
      stagingSkips.skippedSteps++;
      noteStagingSkip(step.kind, touch.skip);
      actSkipped = true;
      return;
    }
    switch (step.kind) {
      case 'tap': case 'long-press': {
        const [x, y] = touch ? touch.point : step.center;
        await bridge.tap(x, y, step.kind === 'long-press' ? 650 : params.tapHoldMs);
        return;
      }
      case 'type': {
        const [x, y] = touch ? touch.point : step.center;
        await bridge.tap(x, y, params.tapHoldMs);
        await sleep(250);
        await bridge.enterText(step.text);
        return;
      }
      case 'scroll': case 'swipe': {
        const cx = screen.width / 2, cy = screen.height / 2;
        const [from, to]: [[number, number], [number, number]] = step.kind === 'scroll'
          ? (step.direction === 'DOWN' ? [[cx, screen.height * 0.72], [cx, screen.height * 0.3]] : [[cx, screen.height * 0.3], [cx, screen.height * 0.72]])
          : (step.direction === 'LEFT' ? [[screen.width * 0.85, cy], [screen.width * 0.15, cy]] : [[screen.width * 0.15, cy], [screen.width * 0.85, cy]]);
        await bridge.swipe(humanSwipePath(from, to, params.swipeMs, rand));
        return;
      }
      case 'pull-to-refresh':
        await bridge.swipe(humanSwipePath([screen.width / 2, screen.height * 0.25], [screen.width / 2, screen.height * 0.7], params.swipeMs + 200, rand));
        return;
      case 'back': case 'hide-keyboard':
        await bridge.back();
        return;
      case 'relaunch':
        relaunches++;
        bridge = await launch();
        logCursor = 0; frameCursor = 0;
        return;
      default:
        // open-link, ime-submit, double-tap: not offered by the iOS runner yet (recorded as no-ops).
        return;
    }
  };

  let cur = await observe();
  let prev = cur;
  /**
   * Staging lane: the controls of this observation that the staging rules refuse are marked as tried in the graph, so
   * the rule policy and the frontier search move on (scroll, hop, back, relaunch). Counted once per state.
   */
  const markRefused = (o: {stateId: string; extracted: {actions: ExploreAction[]}; forbidden: TapBox[]}) => {
    if (!staging) return;
    for (const r of markStagingRefused(graph.states.get(o.stateId), o.extracted.actions, o.forbidden)) {
      stagingSkips.refusedControls++;
      noteStagingSkip(r.kind, r.reason);
    }
  };
  graph.observe(cur.route, cur.stateId, cur.extracted.actions, cur.imeShown, 0);
  markRefused(cur);
  const shoot = async (stateId: string, route: string, step: number) => {
    const shot = await bridge.screenshot(opts.screenshotScale ?? 0.4);
    if (!shot.ok || !shot.png) return;
    const file = `screens/${String(step).padStart(3, '0')}.png`;
    fs.writeFileSync(path.join(opts.outDir, file), shot.png);
    screens.push({stateId, route: normalizeRoute(route), file, step});
  };
  await shoot(cur.stateId, cur.route, 0);
  await drain(0, cur.route);

  const deadline = started + opts.maxMinutes * 60_000;
  let step = 0;
  try {
  for (; step < opts.maxSteps && Date.now() < deadline && !opts.signal?.aborted; step++) {
    const stepStarted = Date.now();
    const params = behaviour.choose();
    // Candidates: every untried non-denied control on this screen, plus the rule policy's own suggestion.
    const node = graph.states.get(cur.stateId);
    const rule = graph.pickRuleAction({stateId: cur.stateId, route: cur.route, actions: cur.extracted.actions, screenHeight: cur.screen.height, imeShown: cur.imeShown, step, sampleInputs: opts.sampleInputs});
    if (rule.action.kind === 'relaunch') {
      if (step - lastRelaunchStep < 12) rule.action = {kind: 'scroll', direction: 'UP'}, rule.reason = 'Rule recovery: relaunch cooling down; scroll up';
      else { lastRelaunchStep = step; graph.stepsSinceNewState = 0; }
    }
    const candidates: {step: ExploreStepAction; action?: ExploreAction; reason: string}[] = [{step: rule.action, action: cur.extracted.actions.find(a => 'actionId' in rule.action && a.id === rule.action.actionId), reason: rule.reason}];
    // Tried controls stay in: the learner's value (not "tried here") decides whether a control is worth repeating
    // (e.g. a carousel's "Next"). Untried controls keep the optimistic prior.
    for (const a of cur.extracted.actions) {
      if (a.kind === 'textField' || !a.enabled) continue;
      if ('actionId' in rule.action && rule.action.actionId === a.id) continue;
      const tried = node?.triedActionKeys.has(a.controlKey);
      candidates.push({step: {kind: 'tap', actionId: a.id, label: a.label, center: a.center, selector: a.selector}, action: a, reason: `Learned: ${tried ? 're-tap' : 'tap'} "${a.label}"`});
    }
    if (!node?.scrolledDown) candidates.push({step: {kind: 'scroll', direction: 'DOWN'}, reason: 'Learned: scroll'});
    const keyOf = (c: typeof candidates[number]) => abstractActionKey(cur.route, c.step, c.action);
    // Staging lane: a step the staging rules would skip is not a candidate (`act` still checks, as the last guard).
    const usable = !staging ? candidates : candidates.filter(c => {
      const t = iosTouch(opts.lane, c.step, c.action, cur.forbidden, rand);
      return !(t && 'skip' in t);
    });
    if (!usable.length) usable.push(node?.scrolledDown
      ? {step: {kind: 'back', count: 1}, reason: 'Staging: no control may be touched here; back'}
      : {step: {kind: 'scroll', direction: 'DOWN'}, reason: 'Staging: no control may be touched here; scroll'});
    const ranked = learner.rank(usable, keyOf);
    const chosen = ranked.best!;
    const key = keyOf(chosen);
    if (chosen.step.kind === 'scroll' && node) node.scrolledDown = true;

    await sleep(params.thinkMs);
    const tAct = Date.now();
    let leftApp = false;
    actSkipped = false;
    try {
      await act(chosen.step, chosen.action, params, cur.screen, cur.forbidden);
      await sleep(params.settleMs);
    } catch (e) {
      if (!session.alive) {
        leftApp = true;
        finding(step, 'app-exit', cur.route, 'The app process ended after this action');
        relaunches++;
        bridge = await launch();
        logCursor = 0; frameCursor = 0;
      } else throw e;
    }
    const actMs = Date.now() - tAct;
    prev = cur;
    cur = await observe();
    const obs = graph.observe(cur.route, cur.stateId, cur.extracted.actions, cur.imeShown, step + 1);
    markRefused(cur);
    const changed = cur.stateId !== prev.stateId || cur.route !== prev.route;
    // A step the last guard skipped touched nothing: it is marked as tried, but no transition (and no dead-control count) is recorded.
    if (actSkipped) graph.states.get(prev.stateId)?.triedActionKeys.add(chosen.action?.controlKey ?? chosen.step.kind);
    else graph.recordTransition(prev.stateId, cur.stateId, prev.route, chosen.action?.controlKey ?? chosen.step.kind, 'label' in chosen.step ? chosen.step.label : chosen.step.kind, chosen.step.kind, changed, step);
    const drained = await drain(step + 1, cur.route);
    let health = 0;
    const h = cur.snap.uiHealth;
    if (h) {
      for (const t of h.rawErrorTexts.samples ?? []) health += finding(step + 1, 'raw-error-text', cur.route, JSON.stringify(t).slice(0, 200));
      if (h.brokenImages.count > 0) health += finding(step + 1, 'broken-image', cur.route, `${h.brokenImages.count} broken image(s)`);
      if (h.clippedTexts.count > 0) health += finding(step + 1, 'clipped-text', cur.route, `${h.clippedTexts.count} clipped text(s)`);
    }
    for (const s of cur.extracted.smallTouchTargets.slice(0, 3)) health += finding(step + 1, 'small-touch-target', cur.route, `${s.label} ${s.widthDp}x${s.heightDp}dp`);
    if (obs.isNewState) await shoot(cur.stateId, cur.route, step + 1);
    const outcome: StepOutcome = {newState: obs.isNewState, newRoute: obs.isNewRoute, changed, newFindings: drained.newFindings + health, newApiOps: drained.newApiOps, leftApp, elapsedMs: params.thinkMs + actMs};
    const reward = stepReward(outcome);
    learner.observe(key, reward);
    behaviour.observe(params, outcome);
    const record: StepRecord = {step: step + 1, atMs: Date.now() - started, route: normalizeRoute(prev.route), stateId: prev.stateId, action: redactStep(chosen.step), reason: chosen.reason,
      learnedKey: key, learnedScore: ranked.scores.find(s => s.key === key)?.score, behaviour: params, outcome, reward, rpc: cur.rpc, observeMs: cur.observeMs, actMs};
    stepsFile.write(JSON.stringify(record) + '\n');
    const floor = (opts.minStepMs ?? 0) - (Date.now() - stepStarted);
    if (floor > 0) await sleep(floor);
  }
  } catch (e) {
    // A failed run still closes the app session and the trace (the job reports the error).
    stepsFile.end();
    await session.stop().catch(() => undefined);
    throw e;
  }
  stepsFile.end();
  store.save();
  await session.stop();
  const consoleTail = redact(session.consoleText.slice(-20_000));
  fs.writeFileSync(path.join(opts.outDir, 'console-tail.log'), consoleTail);
  const summary = {
    schemaVersion: 1, platform: 'ios', kind: opts.kind, device: '…' + opts.udid.replace(/-/g, '').slice(-4), bundleId: opts.bundleId, lane: opts.lane,
    seed, steps: step, minutes: Number(((Date.now() - started) / 60_000).toFixed(2)), companion: info,
    graph: {uniqueStates: graph.states.size, uniqueRoutes: graph.routes.size, routes: [...graph.routes], edges: graph.edges.length, deadControls: graph.confirmedDeadControls().length},
    findings, apiOps: [...seenApiOps].sort(), frames: {count: frames, jankOver32ms: jank}, relaunches, screens,
    ...(staging ? {stagingSkips} : {}),
    learning: {runs: store.data.runs, actionKeys: Object.keys(store.data.actions).length, behaviourBest: behaviour.best()},
  };
  fs.writeFileSync(path.join(opts.outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  return summary;
}

function redactStep(s: ExploreStepAction): ExploreStepAction {
  return s.kind === 'type' ? {...s, text: s.isSecret ? '[secret]' : s.text.slice(0, 40)} : s;
}

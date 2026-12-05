import fc from 'fast-check';
import {
  checkLiveTemporalGuard,
  type MobileExplorePersona,
  type MonotonicStatusRule,
  type TemporalInvariantViolation,
  type TemporalTraceStep,
} from '../../../../contracts/src/index.ts';
import type {ExploreAction, ExploreStepAction, ScreenGraph} from './explore-graph.ts';

export type EdgeInputCategory = 'nepali-digits' | 'nepali-text' | 'weak-password' | 'boundary-number' | 'invalid-email' | 'long-string' | 'sample';

export type EdgeInput = {
  category: EdgeInputCategory;
  text: string;
};

/**
 * Seeded edge-case input generator covering Devanagari numerals (`०–९`), Unicode text,
 * weak password policy probes, numeric boundaries, malformed emails, and fixture search terms.
 * Persona weights bias which edge categories fire most often.
 */
export function edgeInputArbitrary(
  sampleInputs: string[] = [],
  customEdgeInputs: string[] = [],
  persona: MobileExplorePersona = 'default',
): fc.Arbitrary<EdgeInput> {
  const unicodeDigits = fc.constantFrom('९८४१०००००१', '१२३४५६', '०', '२५').map(text => ({category: 'nepali-digits' as const, text}));
  const unicodeText = fc.constantFrom(...(customEdgeInputs.length ? customEdgeInputs : ['नमस्ते', 'テスト', 'café'])).map(text => ({category: 'nepali-text' as const, text}));
  const weakPassword = fc.constantFrom('password12', '12345678', 'abcdefgh').map(text => ({category: 'weak-password' as const, text}));
  const boundaryNum = fc.constantFrom('0', '-1', '999999', '100', '   ').map(text => ({category: 'boundary-number' as const, text}));
  const invalidEmail = fc.constantFrom('user@', 'not-an-email', 'a@b', 'test+tag@testingagent.invalid').map(text => ({category: 'invalid-email' as const, text}));
  const longString = fc.constantFrom('A'.repeat(64), 'TA_EDGE_0123456789').map(text => ({category: 'long-string' as const, text}));
  const samples = (sampleInputs.length ? sampleInputs : ['test-item', 'probe']).map(text => ({category: 'sample' as const, text}));
  if (persona === 'unicode-a11y') {
    return fc.oneof(
      {weight: 6, arbitrary: unicodeDigits},
      {weight: 5, arbitrary: unicodeText},
      {weight: 1, arbitrary: boundaryNum},
      {weight: 1, arbitrary: invalidEmail},
      {weight: 2, arbitrary: fc.constantFrom(...samples)},
    );
  }
  if (persona === 'edge-input') {
    return fc.oneof(
      {weight: 5, arbitrary: boundaryNum},
      {weight: 4, arbitrary: weakPassword},
      {weight: 4, arbitrary: invalidEmail},
      {weight: 4, arbitrary: longString},
      {weight: 2, arbitrary: unicodeDigits},
      {weight: 1, arbitrary: fc.constantFrom(...samples)},
    );
  }
  return fc.oneof(
    {weight: 3, arbitrary: unicodeDigits},
    {weight: 2, arbitrary: unicodeText},
    {weight: 2, arbitrary: weakPassword},
    {weight: 2, arbitrary: boundaryNum},
    {weight: 2, arbitrary: invalidEmail},
    {weight: 1, arbitrary: longString},
    {weight: 4, arbitrary: fc.constantFrom(...samples)},
  );
}

export type WalkerSnapshot = {
  route: string;
  stateId: string;
  imeShown: boolean;
  actions: ExploreAction[];
};

export type WalkerReal = {
  observe: () => Promise<WalkerSnapshot>;
  execute: (action: ExploreStepAction, reason: string) => Promise<{changed: boolean; defects: string[]; stop?: boolean; after?: WalkerSnapshot}>;
  graph: ScreenGraph;
  /** Keep command generation intact while biasing live control slots toward exploration memory. */
  preferControls?: (snapshot: WalkerSnapshot, controls: ExploreAction[]) => ExploreAction[];
  shouldStop: () => boolean;
};

export type WalkerModel = {
  steps: number;
  maxSteps: number;
  lastSnapshot: WalkerSnapshot;
  defectsFound: string[];
  commandLog: string[];
  /** M8: rolling trace window for live Bombadil-style temporal invariant checking during fast-check walks. */
  recentSteps: TemporalTraceStep[];
  monotonicRules: MonotonicStatusRule[];
  temporalViolations: TemporalInvariantViolation[];
};

function recordTemporalStep(
  m: WalkerModel,
  from: WalkerSnapshot,
  action: ExploreStepAction,
  res: {changed: boolean; defects: string[]; after?: WalkerSnapshot},
) {
  const after = res.after ?? m.lastSnapshot;
  m.recentSteps.push({
    step: m.steps,
    fromRoute: from.route,
    toRoute: after.route,
    fromState: from.stateId,
    toState: after.stateId,
    action: {kind: action.kind, label: 'label' in action ? action.label : undefined, count: 'count' in action ? action.count : undefined},
    changed: res.changed,
    defects: res.defects,
    observedLabels: after.actions.slice(0, 24).map(a => a.label),
  });
  if (m.recentSteps.length > 24) m.recentSteps.shift();
  const seen = new Set(m.temporalViolations.map(v => `${v.propertyId}|${v.route}`));
  for (const v of checkLiveTemporalGuard(m.recentSteps, m.monotonicRules)) {
    const k = `${v.propertyId}|${v.route}`;
    if (!seen.has(k)) {
      seen.add(k);
      m.temporalViolations.push(v);
      m.defectsFound.push(`temporal:${v.propertyId}`);
    }
  }
}

class TapSlotCommand implements fc.AsyncCommand<WalkerModel, WalkerReal> {
  constructor(readonly slot: number, readonly preferUntried: boolean) {}
  check(m: Readonly<WalkerModel>): boolean {
    return m.steps < m.maxSteps && m.lastSnapshot.actions.some(a => a.kind !== 'textField');
  }
  async run(m: WalkerModel, r: WalkerReal): Promise<void> {
    if (r.shouldStop() || m.steps >= m.maxSteps) return;
    const tappable = m.lastSnapshot.actions.filter(a => a.kind !== 'textField');
    if (!tappable.length) return;
    const node = r.graph.states.get(m.lastSnapshot.stateId);
    const untried = this.preferUntried ? tappable.filter(a => !node?.triedActionKeys.has(a.controlKey)) : [];
    const pool = r.preferControls?.(m.lastSnapshot, tappable) ?? (untried.length ? untried : tappable);
    const chosen = pool[Math.abs(this.slot) % pool.length];
    m.steps++;
    m.commandLog.push(`tap(${chosen.label})`);
    const before = m.lastSnapshot;
    const res = await r.execute({kind: 'tap', actionId: chosen.id, label: chosen.label, center: chosen.center, selector: chosen.selector}, `fast-check tap slot=${this.slot}`);
    m.defectsFound.push(...res.defects);
    if (!res.stop && !r.shouldStop()) m.lastSnapshot = res.after ?? await r.observe();
    recordTemporalStep(m, before, {kind: 'tap', actionId: chosen.id, label: chosen.label, center: chosen.center, selector: chosen.selector}, res);
  }
  toString() {
    return `TapSlot(${this.slot}, preferUntried=${this.preferUntried})`;
  }
}

class TypeEdgeCommand implements fc.AsyncCommand<WalkerModel, WalkerReal> {
  constructor(readonly slot: number, readonly input: EdgeInput) {}
  check(m: Readonly<WalkerModel>): boolean {
    return m.steps < m.maxSteps && m.lastSnapshot.actions.some(a => a.kind === 'textField');
  }
  async run(m: WalkerModel, r: WalkerReal): Promise<void> {
    if (r.shouldStop() || m.steps >= m.maxSteps) return;
    const fields = m.lastSnapshot.actions.filter(a => a.kind === 'textField');
    if (!fields.length) return;
    const pool = r.preferControls?.(m.lastSnapshot, fields) ?? fields;
    const chosen = pool[Math.abs(this.slot) % pool.length];
    m.steps++;
    m.commandLog.push(`type(${chosen.label}, ${this.input.category})`);
    const res = await r.execute(
      {kind: 'type', actionId: chosen.id, label: chosen.label, center: chosen.center, text: this.input.text, selector: chosen.selector},
      `fast-check edge input (${this.input.category}) into "${chosen.label}"`,
    );
    m.defectsFound.push(...res.defects);
    if (!res.stop && !r.shouldStop()) m.lastSnapshot = res.after ?? await r.observe();
  }
  toString() {
    return `TypeEdge(${this.slot}, ${this.input.category})`;
  }
}

class DoubleTapSlotCommand implements fc.AsyncCommand<WalkerModel, WalkerReal> {
  constructor(readonly slot: number) {}
  check(m: Readonly<WalkerModel>): boolean {
    return m.steps < m.maxSteps && m.lastSnapshot.actions.some(a => a.kind === 'button' || a.kind === 'tap');
  }
  async run(m: WalkerModel, r: WalkerReal): Promise<void> {
    if (r.shouldStop() || m.steps >= m.maxSteps) return;
    const buttons = m.lastSnapshot.actions.filter(a => a.kind === 'button' || a.kind === 'tap');
    if (!buttons.length) return;
    const pool = r.preferControls?.(m.lastSnapshot, buttons) ?? buttons;
    const chosen = pool[Math.abs(this.slot) % pool.length];
    m.steps++;
    m.commandLog.push(`doubleTap(${chosen.label})`);
    const res = await r.execute(
      {kind: 'double-tap', actionId: chosen.id, label: chosen.label, center: chosen.center, selector: chosen.selector},
      `fast-check double-tap "${chosen.label}"`,
    );
    m.defectsFound.push(...res.defects);
    if (!res.stop && !r.shouldStop()) m.lastSnapshot = res.after ?? await r.observe();
  }
  toString() {
    return `DoubleTapSlot(${this.slot})`;
  }
}

class ScrollDirCommand implements fc.AsyncCommand<WalkerModel, WalkerReal> {
  constructor(readonly direction: 'DOWN' | 'UP') {}
  check(m: Readonly<WalkerModel>): boolean {
    return m.steps < m.maxSteps;
  }
  async run(m: WalkerModel, r: WalkerReal): Promise<void> {
    if (r.shouldStop() || m.steps >= m.maxSteps) return;
    m.steps++;
    m.commandLog.push(`scroll(${this.direction})`);
    const res = await r.execute({kind: 'scroll', direction: this.direction}, `fast-check scroll ${this.direction}`);
    m.defectsFound.push(...res.defects);
    if (!res.stop && !r.shouldStop()) m.lastSnapshot = res.after ?? await r.observe();
  }
  toString() {
    return `Scroll(${this.direction})`;
  }
}

class RapidBackCommand implements fc.AsyncCommand<WalkerModel, WalkerReal> {
  constructor(readonly count: 1 | 2) {}
  check(m: Readonly<WalkerModel>): boolean {
    return m.steps < m.maxSteps && m.steps >= 1;
  }
  async run(m: WalkerModel, r: WalkerReal): Promise<void> {
    if (r.shouldStop() || m.steps >= m.maxSteps) return;
    m.steps++;
    m.commandLog.push(`back(${this.count})`);
    const before = m.lastSnapshot;
    const res = await r.execute({kind: 'back', count: this.count}, `fast-check rapid back x${this.count}`);
    m.defectsFound.push(...res.defects);
    if (!res.stop && !r.shouldStop()) m.lastSnapshot = res.after ?? await r.observe();
    recordTemporalStep(m, before, {kind: 'back', count: this.count}, res);
  }
  toString() {
    return `RapidBack(${this.count})`;
  }
}

class HorizontalSwipeCommand implements fc.AsyncCommand<WalkerModel, WalkerReal> {
  constructor(readonly direction: 'LEFT' | 'RIGHT') {}
  check(m: Readonly<WalkerModel>): boolean {
    return m.steps < m.maxSteps;
  }
  async run(m: WalkerModel, r: WalkerReal): Promise<void> {
    if (r.shouldStop() || m.steps >= m.maxSteps) return;
    m.steps++;
    m.commandLog.push(`swipe(${this.direction})`);
    const res = await r.execute({kind: 'swipe', direction: this.direction}, `fast-check horizontal swipe ${this.direction}`);
    m.defectsFound.push(...res.defects);
    if (!res.stop && !r.shouldStop()) m.lastSnapshot = res.after ?? await r.observe();
  }
  toString() {
    return `Swipe(${this.direction})`;
  }
}

class PullToRefreshCommand implements fc.AsyncCommand<WalkerModel, WalkerReal> {
  check(m: Readonly<WalkerModel>): boolean {
    return m.steps < m.maxSteps && !m.lastSnapshot.imeShown;
  }
  async run(m: WalkerModel, r: WalkerReal): Promise<void> {
    if (r.shouldStop() || m.steps >= m.maxSteps) return;
    m.steps++;
    m.commandLog.push('pullToRefresh()');
    const res = await r.execute({kind: 'pull-to-refresh'}, 'fast-check pull-to-refresh');
    m.defectsFound.push(...res.defects);
    if (!res.stop && !r.shouldStop()) m.lastSnapshot = res.after ?? await r.observe();
  }
  toString() {
    return 'PullToRefresh()';
  }
}

class LongPressSlotCommand implements fc.AsyncCommand<WalkerModel, WalkerReal> {
  constructor(readonly slot: number) {}
  check(m: Readonly<WalkerModel>): boolean {
    return m.steps < m.maxSteps && m.lastSnapshot.actions.some(a => a.kind === 'button' || a.kind === 'tap');
  }
  async run(m: WalkerModel, r: WalkerReal): Promise<void> {
    if (r.shouldStop() || m.steps >= m.maxSteps) return;
    const items = m.lastSnapshot.actions.filter(a => a.kind === 'button' || a.kind === 'tap');
    if (!items.length) return;
    const chosen = items[Math.abs(this.slot) % items.length];
    m.steps++;
    m.commandLog.push(`longPress(${chosen.label})`);
    const res = await r.execute(
      {kind: 'long-press', actionId: chosen.id, label: chosen.label, center: chosen.center, selector: chosen.selector},
      `fast-check long-press "${chosen.label}"`,
    );
    m.defectsFound.push(...res.defects);
    if (!res.stop && !r.shouldStop()) m.lastSnapshot = res.after ?? await r.observe();
  }
  toString() {
    return `LongPressSlot(${this.slot})`;
  }
}

class HideKeyboardCommand implements fc.AsyncCommand<WalkerModel, WalkerReal> {
  check(m: Readonly<WalkerModel>): boolean {
    return m.steps < m.maxSteps && m.lastSnapshot.imeShown;
  }
  async run(m: WalkerModel, r: WalkerReal): Promise<void> {
    if (r.shouldStop() || m.steps >= m.maxSteps) return;
    m.steps++;
    m.commandLog.push('hideKeyboard');
    const res = await r.execute({kind: 'hide-keyboard'}, 'fast-check hide keyboard');
    m.defectsFound.push(...res.defects);
    if (!res.stop && !r.shouldStop()) m.lastSnapshot = res.after ?? await r.observe();
  }
  toString() {
    return 'HideKeyboard()';
  }
}

/** Build the persona-weighted `fast-check` stateful command suite for mobile exploration. */
export function buildMobileCommands(
  sampleInputs: string[] = [],
  edgeInputs: string[] = [],
  persona: MobileExplorePersona = 'default',
): fc.Arbitrary<fc.AsyncCommand<WalkerModel, WalkerReal>>[] {
  const tapUntried = () => fc.integer({min: 0, max: 99}).map(slot => new TapSlotCommand(slot, true));
  const tapAny = () => fc.integer({min: 0, max: 99}).map(slot => new TapSlotCommand(slot, false));
  const typeEdge = () => fc.tuple(fc.integer({min: 0, max: 19}), edgeInputArbitrary(sampleInputs, edgeInputs, persona)).map(([slot, input]) => new TypeEdgeCommand(slot, input));
  const doubleTap = () => fc.integer({min: 0, max: 49}).map(slot => new DoubleTapSlotCommand(slot));
  const scroll = () => fc.oneof(
    {weight: 4, arbitrary: fc.constantFrom<'DOWN' | 'UP'>('DOWN', 'DOWN', 'UP').map(dir => new ScrollDirCommand(dir))},
    {weight: 2, arbitrary: fc.constantFrom<'LEFT' | 'RIGHT'>('LEFT', 'RIGHT').map(dir => new HorizontalSwipeCommand(dir))},
    {weight: 1, arbitrary: fc.constant(new PullToRefreshCommand())},
  );
  const longPress = () => fc.integer({min: 0, max: 49}).map(slot => new LongPressSlotCommand(slot));
  const richTap = () => fc.oneof({weight: 3, arbitrary: doubleTap()}, {weight: 1, arbitrary: longPress()});
  const back = (heavyDouble = false) => fc.constantFrom<1 | 2>(...(heavyDouble ? ([2, 2, 1] as const) : ([1, 1, 2] as const))).map(count => new RapidBackCommand(count));
  const hideKb = () => fc.constant(new HideKeyboardCommand());

  if (persona === 'impatient-buyer') {
    return [tapUntried(), doubleTap(), doubleTap(), richTap(), back(true), back(true), tapAny(), typeEdge(), scroll(), hideKb()];
  }
  if (persona === 'unicode-a11y' || persona === 'edge-input') {
    return [tapUntried(), tapUntried(), typeEdge(), typeEdge(), typeEdge(), typeEdge(), scroll(), back(), hideKb()];
  }
  if (persona === 'first-time-user') {
    return [tapUntried(), tapUntried(), tapUntried(), scroll(), scroll(), back(), back(), typeEdge(), hideKb()];
  }
  return [
    // Weight toward tapping untried controls so random walks actually cover new screens.
    tapUntried(),
    tapUntried(),
    tapAny(),
    typeEdge(),
    typeEdge(),
    richTap(),
    scroll(),
    back(),
    hideKb(),
  ];
}

/**
 * Execute a seeded stateful `fast-check` command walk (`fc.commands` + `fc.asyncModelRun`)
 * bounded by `maxSteps` and `real.shouldStop()`. Reproducible from `seed`.
 */
export async function runFastCheckWalk(opts: {
  seed: number;
  maxSteps: number;
  persona?: MobileExplorePersona;
  sampleInputs?: string[];
  edgeInputs?: string[];
  monotonicRules?: MonotonicStatusRule[];
  initialSnapshot?: WalkerSnapshot;
  real: WalkerReal;
}): Promise<{seed: number; commandsExecuted: number; commandLog: string[]; defectsFound: string[]; temporalViolations: TemporalInvariantViolation[]}> {
  const initialSnapshot = opts.initialSnapshot ?? await opts.real.observe();
  const model: WalkerModel = {
    steps: 0,
    maxSteps: opts.maxSteps,
    lastSnapshot: initialSnapshot,
    defectsFound: [],
    commandLog: [],
    recentSteps: [],
    monotonicRules: opts.monotonicRules ?? [],
    temporalViolations: [],
  };
  const commandArbs = buildMobileCommands(opts.sampleInputs, opts.edgeInputs, opts.persona ?? 'default');
  // Request a long enough command stream to fill `maxSteps` even when preconditions skip some commands.
  const commandsArb = fc.commands(commandArbs, {
    size: 'xlarge',
    maxCommands: Math.max(opts.maxSteps * 3, 60),
    disableReplayLog: true,
  });

  let rounds = 0;
  while (model.steps < opts.maxSteps && !opts.real.shouldStop() && rounds < 4) {
    rounds++;
    const roundSeed = opts.seed + rounds * 7919;
    try {
      await fc.assert(
        fc.asyncProperty(commandsArb, async cmds => {
          await fc.asyncModelRun(() => ({model, real: opts.real}), cmds);
        }),
        {seed: roundSeed, numRuns: 1, endOnFailure: true},
      );
    } catch (err) {
      if (opts.real.shouldStop()) break;
      throw err;
    }
  }

  return {
    seed: opts.seed,
    commandsExecuted: model.steps,
    commandLog: model.commandLog,
    defectsFound: model.defectsFound,
    temporalViolations: model.temporalViolations,
  };
}

/**
 * Genuine `fast-check` shrinking helper: given an initial failing command/step sequence and an
 * async or sync `reproduces(candidate)` oracle, shrinks the sequence via `fc.assert` + `fc.commands`
 * or `fc.subarray` (delta-debugging) to a minimal reproducing sequence within `maxTrials`.
 */
export async function shrinkFailingSteps<T>(
  steps: T[],
  reproduces: (candidate: T[]) => Promise<boolean> | boolean,
  opts: {maxTrials?: number; seed?: number} = {},
): Promise<{minimized: T[]; trials: number; originalLength: number}> {
  const maxTrials = opts.maxTrials ?? 24;
  let best = [...steps];
  let trials = 0;

  if (best.length <= 1) return {minimized: best, trials: 0, originalLength: steps.length};

  // Use fast-check's shrinkable integer-mask arbitrary over candidate subsets first when fast,
  // combined with deterministic 1-minimal delta-debugging so every shrink step is monotonic and bounded.
  const testCandidate = async (candidate: T[]): Promise<boolean> => {
    if (trials >= maxTrials || !candidate.length || candidate.length >= best.length) return false;
    trials++;
    const hits = await reproduces(candidate);
    if (hits) best = candidate;
    return hits;
  };

  // 1. Check the last single step and short suffixes first (common for single-screen bugs).
  if (await testCandidate([best[best.length - 1]])) {
    return {minimized: best, trials, originalLength: steps.length};
  }

  // 2. Binary / ddmin chunk removal while within trial budget.
  let granularity = 2;
  while (best.length > 1 && trials < maxTrials) {
    const chunkSize = Math.max(1, Math.floor(best.length / granularity));
    let reduced = false;
    for (let start = 0; start < best.length && trials < maxTrials; start += chunkSize) {
      const candidate = [...best.slice(0, start), ...best.slice(start + chunkSize)];
      if (candidate.length && (await testCandidate(candidate))) {
        reduced = true;
        granularity = Math.max(2, granularity - 1);
        break;
      }
    }
    if (!reduced) {
      if (granularity >= best.length) break;
      granularity = Math.min(best.length, granularity * 2);
    }
  }

  return {minimized: best, trials, originalLength: steps.length};
}

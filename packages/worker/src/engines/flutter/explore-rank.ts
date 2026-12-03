/**
 * W10 X3.3 — the five ranking levels (plan Appendix B), implementing the explorer seam `Ranker`.
 *
 *  - L0 campaign: Thompson sampling over arms (strategy × persona × account role × device class × feature area) on
 *    reward per device-minute, every arm keeping a 5% floor. Ablation: uniform rotation.
 *  - L1 frontier: untried actions × route novelty × staleness ÷ √(visits + 1). Ablation: nearest frontier (the
 *    seam's `undefined`).
 *  - L2 action: UCB1 on abstract action keys with back-off (route + label → label → control kind), so "Skip" or
 *    "Next" learned on one screen transfers to new screens. Ablation: rule order.
 *  - L3 input: a bandit per field type over input classes (valid, boundary, empty, long, unicode with Devanagari,
 *    Nepali numerals ०-९, pasted). Ablation: `ruleTextForField` only (the seam's `undefined`).
 *  - L4 behaviour: `BehaviourOptimizer` with two objectives, fast mode and human mode. Ablation: fixed defaults.
 *
 * Every level is switched on or off independently and seeded. Statistics serialise to the plain `learn_stats`
 * shape `{level, key, n, mean}`; `exportLearnStats()` returns only what was learned since the last import (deltas),
 * so the coordinator can pool many workers without double counting.
 */
import {mergeLearnStat, type LearnStat} from '../../../../contracts/src/reward.ts';
import type {RankContext, RankLevel, Ranker, WorldCell} from './explore-driver.ts';
import {normalizeRoute, ruleTextForField, type ExploreAction, type ExploreStepAction} from './explore-graph.ts';
import {abstractActionKey, ActionValueLearner, BEHAVIOUR_ARMS, BehaviourOptimizer, LearnStore, type BehaviourParams, type StepOutcome} from './explore-learn.ts';

export const RANK_LEVELS: readonly RankLevel[] = ['L0', 'L1', 'L2', 'L3', 'L4'];

/** Seeded PRNG (mulberry32). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand: () => number): number {
  const u = Math.max(1e-12, rand()), v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

type Stat = {n: number; mean: number};
const addObs = (s: Stat | undefined, reward: number, weight = 1): Stat => {
  const t = s ?? {n: 0, mean: 0};
  if (!(weight > 0) || !Number.isFinite(reward)) return t;
  t.n += weight;
  t.mean += ((reward - t.mean) * weight) / t.n;
  return t;
};

/** Imported (pooled) statistics plus what this process learned since; exports only the local part. */
export class StatTable {
  private readonly base = new Map<string, Stat>();
  private readonly local = new Map<string, Stat>();
  constructor(readonly level: RankLevel) {}
  get(key: string): Stat {
    const b = this.base.get(key), l = this.local.get(key);
    if (!b && !l) return {n: 0, mean: 0};
    if (!b) return {...l!};
    if (!l) return {...b};
    return mergeLearnStat({level: this.level, key, ...b}, {level: this.level, key, ...l});
  }
  observe(key: string, reward: number, weight = 1) { this.local.set(key, addObs(this.local.get(key), reward, weight)); }
  keys(): string[] { return [...new Set([...this.base.keys(), ...this.local.keys()])]; }
  import(stats: readonly LearnStat[]) {
    for (const s of stats) if (s.level === this.level) {
      const prev = this.base.get(s.key);
      this.base.set(s.key, prev ? mergeLearnStat({level: s.level, key: s.key, ...prev}, s) : {n: s.n, mean: s.mean});
    }
  }
  /** Local deltas; `commit` moves them into the base (call after the coordinator accepted them). */
  export(commit = false): LearnStat[] {
    const out = [...this.local].map(([key, s]) => ({level: this.level, key, n: s.n, mean: s.mean}));
    if (commit) { this.import(out); this.local.clear(); }
    return out;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// L0 — campaign planner.
// ---------------------------------------------------------------------------------------------------------------

export type ArmDimensions = {strategy: string[]; persona: string[]; accountRole: string[]; deviceClass: string[]; featureArea: string[]};
export type Arm = {key: string} & {[K in keyof ArmDimensions]: string};

export function armsFrom(dims: ArmDimensions): Arm[] {
  const out: Arm[] = [];
  for (const strategy of dims.strategy) for (const persona of dims.persona) for (const accountRole of dims.accountRole)
    for (const deviceClass of dims.deviceClass) for (const featureArea of dims.featureArea)
      out.push({key: `strategy=${strategy};persona=${persona};role=${accountRole};device=${deviceClass};area=${featureArea}`, strategy, persona, accountRole, deviceClass, featureArea});
  return out;
}

/**
 * Gaussian Thompson sampling on reward per device-minute (weight = device-minutes). The 5% floor is enforced on
 * realised pulls, not just in expectation: an arm whose share would fall below `floor` of all slots is pulled next
 * (the least-pulled first), so the first slots rotate through every arm and no arm ever drops under 5% (± one slot).
 * With more than 1/floor (20) arms the floor cannot hold for all of them and the planner is pure rotation
 * (`floorBinding`); give it fewer arms.
 */
export class CampaignPlanner {
  readonly stats = new StatTable('L0');
  private rr = 0;
  private readonly rand: () => number;
  constructor(readonly arms: readonly Arm[] | readonly string[], private readonly opts: {seed?: number; enabled?: boolean; floor?: number; priorSd?: number; priorMean?: number} = {}) {
    if (!arms.length) throw Error('CampaignPlanner: no arms');
    this.rand = seededRandom(opts.seed ?? 1);
  }
  private keyOf(i: number) { const a = this.arms[i]; return typeof a === 'string' ? a : a.key; }
  get floor() { return this.opts.floor ?? 0.05; }
  get floorBinding() { return this.floor * this.arms.length >= 1; }

  private readonly pulls: number[] = [];
  private totalPulls = 0;

  /** Next slot's arm. */
  choose(): string {
    const k = this.arms.length;
    if (this.opts.enabled === false) return this.keyOf(this.rr++ % k);
    const i = this.pick(k);
    this.pulls[i] = (this.pulls[i] ?? 0) + 1;
    this.totalPulls++;
    return this.keyOf(i);
  }

  private pick(k: number): number {
    let under = -1;
    for (let i = 0; i < k; i++) {
      const n = this.pulls[i] ?? 0;
      if (n < this.floor * (this.totalPulls + 1) && (under < 0 || n < (this.pulls[under] ?? 0))) under = i;
    }
    if (under >= 0) return under;
    const sd = this.opts.priorSd ?? 1, prior = this.opts.priorMean ?? 0;
    let best = 0, bestSample = -Infinity;
    for (let i = 0; i < k; i++) {
      const s = this.stats.get(this.keyOf(i));
      // Posterior of the mean with a unit-weight prior at `prior`.
      const mean = (s.n * s.mean + prior) / (s.n + 1);
      const sample = mean + (sd / Math.sqrt(s.n + 1)) * gaussian(this.rand);
      if (sample > bestSample) { bestSample = sample; best = i; }
    }
    return best;
  }

  /** Record a finished slot: total reward and the device-minutes it used. */
  observe(arm: string, reward: number, deviceMinutes: number) {
    if (!(deviceMinutes > 0)) return;
    this.stats.observe(arm, reward / deviceMinutes, deviceMinutes);
  }

  /** `Ranker.credit('L0', arm, rewardPerDeviceMinute)` from the ledger: one device-minute of weight. */
  credit(arm: string, rewardPerMinute: number) { this.stats.observe(arm, rewardPerMinute, 1); }
}

// ---------------------------------------------------------------------------------------------------------------
// L1 — frontier.
// ---------------------------------------------------------------------------------------------------------------

/**
 * Frontier score = untried × routeNovelty × staleness ÷ √(visits + 1).
 *  - routeNovelty = 1 / (1 + ln(1 + visits of all known cells on the same route)): rarely visited routes first;
 *  - staleness = 1 + min(minutes since last seen, 60) / 10, doubled when the world graph marks the cell stale
 *    (seen on an older build). "Now" is the newest `lastSeenAt` among the candidates (no clock read).
 */
export function frontierScores(cells: readonly WorldCell[], nowMs?: number): {cell: WorldCell; score: number}[] {
  const routeVisits = new Map<string, number>();
  for (const c of cells) { const r = normalizeRoute(c.route); routeVisits.set(r, (routeVisits.get(r) ?? 0) + c.visits); }
  const times = cells.map((c) => Date.parse(c.lastSeenAt)).filter(Number.isFinite);
  const now = nowMs ?? (times.length ? Math.max(...times) : 0);
  return cells.map((cell) => {
    const novelty = 1 / (1 + Math.log(1 + (routeVisits.get(normalizeRoute(cell.route)) ?? 0)));
    const seen = Date.parse(cell.lastSeenAt);
    const ageMin = Number.isFinite(seen) ? Math.max(0, now - seen) / 60_000 : 0;
    const staleness = (1 + Math.min(ageMin, 60) / 10) * (cell.stale ? 2 : 1);
    return {cell, score: (Math.max(0, cell.untriedActions) * novelty * staleness) / Math.sqrt(cell.visits + 1)};
  });
}

// ---------------------------------------------------------------------------------------------------------------
// L2 — actions with back-off.
// ---------------------------------------------------------------------------------------------------------------

/** Back-off chain of an `abstractActionKey`: [route+label, label (any route), control kind (any route, any label)]. */
export function backoffKeys(fullKey: string): [string, string, string] {
  const parts = fullKey.split('|');
  const [, kind, ctrl] = parts;
  if (parts.length >= 4) return [fullKey, `*|${parts.slice(1).join('|')}`, `*|${kind}|${ctrl}`];
  // scroll/swipe/back keys have no label: route+gesture → gesture → gesture kind.
  return [fullKey, `*|${parts.slice(1).join('|')}`, `*|${kind ?? 'unknown'}`];
}

export function stepForAction(action: ExploreAction): ExploreStepAction {
  return action.kind === 'textField'
    ? {kind: 'type', actionId: action.id, label: action.label, center: action.center, text: ''}
    : {kind: 'tap', actionId: action.id, label: action.label, center: action.center};
}

export function actionKeyFor(route: string, action: ExploreAction): string {
  return abstractActionKey(route, stepForAction(action), action);
}

/**
 * UCB1 over abstract action keys with hierarchical back-off: the mean of a key is shrunk towards its label-level
 * mean, which is shrunk towards its control-kind mean, which is shrunk towards the optimistic prior; each level with
 * pseudo-count `shrink`. The exploration bonus uses the most specific count, so a never-tried "Next" on a new screen
 * gets the full bonus *and* the mean learned for "Next" elsewhere.
 */
export class BackoffActionLearner extends ActionValueLearner {
  shrink = 2;
  readonly stats = new StatTable('L2');
  private observed = 0;
  constructor(private readonly learnStore: LearnStore) { super(learnStore); }

  private raw(key: string): Stat {
    const s = this.learnStore.data.actions[key];
    const local = this.stats.get(key);
    // The LearnStore already holds local updates (observe writes both), so it is the source of truth for n/mean.
    return s ? {n: s.n, mean: s.mean} : local;
  }

  /** Shrunk mean and specific count for a full key. */
  estimate(key: string): {mean: number; n: number} {
    const [full, label, kind] = backoffKeys(key);
    const k = this.raw(kind), l = this.raw(label), f = this.raw(full);
    const p = this.shrink;
    const mKind = (k.n * k.mean + p * this.prior) / (k.n + p);
    const mLabel = (l.n * l.mean + p * mKind) / (l.n + p);
    const mFull = (f.n * f.mean + p * mLabel) / (f.n + p);
    return {mean: mFull, n: f.n};
  }

  override value(key: string): {mean: number; n: number} { return this.estimate(key); }

  override score(key: string): number {
    const {mean, n} = this.estimate(key);
    const total = Math.max(2, this.observed + 1);
    return mean + this.c * Math.sqrt(Math.log(total) / (n + 1));
  }

  override observe(key: string, reward: number) {
    this.observed++;
    for (const k of new Set(backoffKeys(key))) {
      const s = (this.learnStore.data.actions[k] ??= {n: 0, mean: 0, last: 0});
      s.n += 1;
      s.mean += (reward - s.mean) / s.n;
      s.last = reward;
      this.stats.observe(k, reward);
    }
  }

  /** Pool coordinator statistics into the store (counts add, means weighted). */
  importLearnStats(stats: readonly LearnStat[]) {
    for (const s of stats) if (s.level === 'L2') {
      const prev = this.learnStore.data.actions[s.key];
      const merged = prev ? mergeLearnStat({level: 'L2', key: s.key, n: prev.n, mean: prev.mean}, s) : s;
      this.learnStore.data.actions[s.key] = {n: merged.n, mean: merged.mean, last: prev?.last ?? merged.mean};
    }
    this.stats.import(stats);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// L3 — inputs.
// ---------------------------------------------------------------------------------------------------------------

export const INPUT_CLASSES = ['valid', 'boundary', 'empty', 'long', 'unicode', 'nepali-numerals', 'pasted'] as const;
export type InputClass = typeof INPUT_CLASSES[number];
export const FIELD_TYPES = ['email', 'phone', 'otp', 'search', 'number', 'date', 'name', 'url', 'text'] as const;
export type FieldType = typeof FIELD_TYPES[number] | 'secret';

export function fieldTypeOf(field: Pick<ExploreAction, 'label' | 'hint' | 'identifier' | 'obscured'>): FieldType {
  const h = `${field.label} ${field.hint} ${field.identifier}`.toLowerCase();
  if (field.obscured || /password|passcode|secret|token/.test(h)) return 'secret';
  if (/e-?mail|user\s*id/.test(h)) return 'email';
  if (/phone|mobile|contact/.test(h)) return 'phone';
  if (/otp|\bcode\b|\bpin\b|invite|verification/.test(h)) return 'otp';
  if (/search|find|query/.test(h)) return 'search';
  if (/\bage\b|amount|price|qty|quantity|count|number|\bno\.?\b/.test(h)) return 'number';
  if (/date|dob|birth|day/.test(h)) return 'date';
  if (/url|link|website/.test(h)) return 'url';
  if (/name/.test(h)) return 'name';
  return 'text';
}

const VALID: Record<typeof FIELD_TYPES[number], string> = {
  email: 'ta-explore@testingagent.invalid', phone: '5550100001', otp: '123456', search: 'test', number: '25',
  date: '2026-01-15', name: 'TA Explorer', url: 'https://testingagent.invalid/x', text: 'TA-Check',
};
const BOUNDARY: Record<typeof FIELD_TYPES[number], string[]> = {
  email: ['a@b.co', 'x+tag@testingagent.invalid'], phone: ['0000000000', '+977000000000000'], otp: ['000000', '1'],
  search: ['a', '%'], number: ['0', '-1', '2147483648', '0.0001'], date: ['1900-01-01', '2099-12-31', '2026-02-29'],
  name: ['A', "O'Brien-Ünal"], url: ['http://a', 'https://testingagent.invalid/' + 'p'.repeat(60)], text: ['x', '0'],
};
const NEPALI_DIGITS = '०१२३४५६७८९';
const toNepaliDigits = (s: string) => s.replace(/[0-9]/g, (d) => NEPALI_DIGITS[Number(d)]);

/** Deterministic synthetic text for a field type and input class (never a credential; `secret` fields return undefined). */
export function inputFor(type: FieldType, cls: InputClass, step = 0): string | undefined {
  if (type === 'secret') return undefined;
  const valid = VALID[type];
  switch (cls) {
    case 'valid': return valid;
    case 'boundary': { const b = BOUNDARY[type]; return b[step % b.length]; }
    case 'empty': return '';
    case 'long': return type === 'number' || type === 'phone' || type === 'otp' ? '9'.repeat(64) : type === 'email' ? `${'a'.repeat(240)}@testingagent.invalid` : 'TA-long-'.repeat(40);
    case 'unicode': return type === 'email' ? 'परीक्षण@testingagent.invalid' : 'नेपाल परीक्षण ✓ Ünïcødé 😀';
    case 'nepali-numerals': return /\d/.test(valid) ? toNepaliDigits(valid) : `परीक्षण ${toNepaliDigits('123')}`;
    case 'pasted': return `  ${valid} \n`;
  }
}

export class InputBandit {
  c = 0.8;
  readonly stats = new StatTable('L3');
  constructor(private readonly rand: () => number) {}
  key(type: FieldType, cls: InputClass) { return `${type}|${cls}`; }
  choose(type: FieldType): InputClass {
    const unseen = INPUT_CLASSES.filter((c) => this.stats.get(this.key(type, c)).n < 1);
    if (unseen.length) return unseen[Math.floor(this.rand() * unseen.length)];
    const total = INPUT_CLASSES.reduce((a, c) => a + this.stats.get(this.key(type, c)).n, 0);
    let best: InputClass = 'valid', bestScore = -Infinity;
    for (const c of INPUT_CLASSES) {
      const s = this.stats.get(this.key(type, c));
      const score = s.mean + this.c * Math.sqrt(Math.log(Math.max(2, total)) / s.n);
      if (score > bestScore) { bestScore = score; best = c; }
    }
    return best;
  }
  observe(key: string, reward: number) { this.stats.observe(key, reward); }
}

// ---------------------------------------------------------------------------------------------------------------
// L4 — behaviour with two objectives.
// ---------------------------------------------------------------------------------------------------------------

/** The `m9-baseline` timing (ablation arm). */
export const FIXED_BEHAVIOUR: Readonly<BehaviourParams> = Object.freeze({thinkMs: 600, tapHoldMs: 80, swipeMs: 320, settleMs: 700});
/** Typical human timings the human-mode objective pulls towards (settle is the app's time, not the user's). */
export const HUMAN_BEHAVIOUR_TARGETS: Readonly<Pick<BehaviourParams, 'thinkMs' | 'tapHoldMs' | 'swipeMs'>> = Object.freeze({thinkMs: 1100, tapHoldMs: 100, swipeMs: 320});

/** Human-mode objective: effect, minus distance (mean |ln ratio|) from human timings, minus settle time. */
export function humanObjective(params: BehaviourParams, o: StepOutcome): number {
  const keys = Object.keys(HUMAN_BEHAVIOUR_TARGETS) as (keyof typeof HUMAN_BEHAVIOUR_TARGETS)[];
  const deviation = keys.reduce((a, k) => a + Math.abs(Math.log(params[k] / HUMAN_BEHAVIOUR_TARGETS[k])), 0) / keys.length;
  return (o.changed ? 1 : 0) + (o.newState ? 0.3 : 0) - (o.leftApp ? 1 : 0) - deviation - params.settleMs / 4000;
}

export class DualBehaviour {
  readonly fast: BehaviourOptimizer;
  readonly human: BehaviourOptimizer;
  readonly stats = new StatTable('L4');
  constructor(rand: () => number, stores: {fast?: LearnStore; human?: LearnStore} = {}, private readonly enabled = true) {
    this.fast = new BehaviourOptimizer(stores.fast ?? LearnStore.inMemory(), rand);
    this.human = new BehaviourOptimizer(stores.human ?? LearnStore.inMemory(), rand, humanObjective);
  }
  choose(mode: 'fast' | 'human'): BehaviourParams {
    if (!this.enabled) return {...FIXED_BEHAVIOUR};
    return (mode === 'fast' ? this.fast : this.human).choose();
  }
  observe(mode: 'fast' | 'human', params: BehaviourParams, o: StepOutcome) {
    if (!this.enabled) return;
    (mode === 'fast' ? this.fast : this.human).observe(params, o);
    const r = mode === 'fast'
      ? (o.changed ? 1 : 0) + (o.newState ? 0.3 : 0) - (o.leftApp ? 1 : 0) - (o.elapsedMs ?? 0) / 4000
      : humanObjective(params, o);
    for (const p of Object.keys(BEHAVIOUR_ARMS) as (keyof typeof BEHAVIOUR_ARMS)[]) this.stats.observe(`${mode}|${p}=${params[p]}`, r);
  }
  best(mode: 'fast' | 'human') { return this.enabled ? (mode === 'fast' ? this.fast : this.human).best() : {...FIXED_BEHAVIOUR}; }
}

// ---------------------------------------------------------------------------------------------------------------
// The ranker.
// ---------------------------------------------------------------------------------------------------------------

export type LevelRankerOptions = {
  /** Enabled levels (default all five). A disabled level behaves exactly like its ablation arm. */
  levels?: readonly RankLevel[];
  seed?: number;
  /** Persistent store for L2 (the existing per-worker `.state/learn/*.json`); default in memory. */
  store?: LearnStore;
  /** L0 arms; default a single `default` arm. */
  arms?: readonly Arm[] | readonly string[];
  /** L0 floor (default 5%). */
  floor?: number;
  behaviourStores?: {fast?: LearnStore; human?: LearnStore};
};

export class LevelRanker implements Ranker {
  readonly levels: readonly RankLevel[];
  readonly campaign: CampaignPlanner;
  readonly actions: BackoffActionLearner;
  readonly inputs: InputBandit;
  readonly behaviour: DualBehaviour;
  readonly frontierStats = new StatTable('L1');
  private readonly on: Set<RankLevel>;

  constructor(opts: LevelRankerOptions = {}) {
    this.levels = [...(opts.levels ?? RANK_LEVELS)];
    this.on = new Set(this.levels);
    const seed = opts.seed ?? 1;
    this.campaign = new CampaignPlanner(opts.arms ?? ['default'], {seed: seed ^ 0x1001, enabled: this.on.has('L0'), floor: opts.floor});
    this.actions = new BackoffActionLearner(opts.store ?? LearnStore.inMemory());
    this.inputs = new InputBandit(seededRandom(seed ^ 0x3003));
    this.behaviour = new DualBehaviour(seededRandom(seed ^ 0x4004), opts.behaviourStores, this.on.has('L4'));
  }

  enabled(level: RankLevel) { return this.on.has(level); }

  actionKey(ctx: Pick<RankContext, 'route'>, action: ExploreAction) { return actionKeyFor(ctx.route, action); }

  rankActions(ctx: RankContext, candidates: ExploreAction[]): ExploreAction[] {
    if (!this.on.has('L2') || candidates.length < 2) return candidates;
    const scored = candidates.map((c, i) => ({c, i, s: this.actions.score(this.actionKey(ctx, c))}));
    scored.sort((a, b) => b.s - a.s || a.i - b.i);
    return scored.map((x) => x.c);
  }

  /** `inputClass` is the L3 credit key (`fieldType|class`). Secret fields always use the caller's credentials. */
  chooseInput(ctx: RankContext, field: ExploreAction): {inputClass: string; text: string} | undefined {
    if (!this.on.has('L3')) return undefined;
    const type = fieldTypeOf(field);
    if (type === 'secret') return undefined;
    const cls = this.inputs.choose(type);
    const text = cls === 'valid' ? ruleTextForField(field, {step: ctx.step}).text : inputFor(type, cls, ctx.step)!;
    return {inputClass: this.inputs.key(type, cls), text};
  }

  chooseFrontier(cells: WorldCell[]): WorldCell | undefined {
    if (!this.on.has('L1') || !cells.length) return undefined;
    const scored = frontierScores(cells);
    let best = scored[0];
    for (const s of scored) if (s.score > best.score) best = s;
    return best.score > 0 ? best.cell : undefined;
  }

  credit(level: RankLevel, key: string, reward: number): void {
    if (!Number.isFinite(reward) || !key) return;
    switch (level) {
      case 'L0': if (this.on.has('L0')) this.campaign.credit(key, reward); break;
      case 'L1': if (this.on.has('L1')) this.frontierStats.observe(key, reward); break;
      case 'L2': if (this.on.has('L2')) this.actions.observe(key, reward); break;
      case 'L3': if (this.on.has('L3')) this.inputs.observe(key, reward); break;
      case 'L4': if (this.on.has('L4')) this.behaviour.stats.observe(key, reward); break;
    }
  }

  /** Deltas learned since the last import, as `learn_stats` rows. `commit` folds them into the local base. */
  exportLearnStats(commit = false): LearnStat[] {
    return [
      ...this.campaign.stats.export(commit), ...this.frontierStats.export(commit), ...this.actions.stats.export(commit),
      ...this.inputs.stats.export(commit), ...this.behaviour.stats.export(commit),
    ];
  }

  /** Load pooled statistics (e.g. from `GET learn_stats` on the coordinator). */
  importLearnStats(stats: readonly LearnStat[]) {
    this.campaign.stats.import(stats);
    this.frontierStats.import(stats);
    this.actions.importLearnStats(stats);
    this.inputs.stats.import(stats);
    this.behaviour.stats.import(stats);
  }
}

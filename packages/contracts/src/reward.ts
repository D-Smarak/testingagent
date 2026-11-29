/**
 * W10 X3.1 — reward ledger v2 (plan `docs/fleet/sites/fedora-lab/W10_EXPLORATION_INTELLIGENCE.md`, Appendix A).
 *
 * Pure and deterministic: no I/O, no clock reads (time comes only from the events' `atMs`), no randomness.
 * The ledger never grades the explorer's opinion: every event names an independent source (route log, network
 * tap, image hash, deterministic check, reproducer, board, driver, usage meter) and the ledger only applies the
 * locked weights, dedup scopes and caps below.
 *
 * Guards (Appendix A), all enforced here, not by the emitter:
 *  - new cell: once per cell per build;
 *  - new route: first reach *by tapping*, per run (2) and ever (6); a `navigate` jump pays nothing and does not
 *    consume the route (a later tap-reach still pays); the same rule covers feature areas (once per campaign);
 *  - new API operation: per run (0.25) and ever (1), at most 4 paid per step per kind;
 *  - novel screenshot (hash far from every stored shot, decided by `NoveltyIndex`): 1 per step, 6 per route per
 *    build, the same hash bucket once per build;
 *  - candidate finding: a signature pays once per build (E0 0.5, E1 1; an E0 later seen at E1 pays only the
 *    difference), at most 2 signatures per step; a repeat pays 0;
 *  - confirmed (E2 8, E3 +4), accepted (E5 +16) and dismissed (−8) findings: once per signature ever; paid later,
 *    with credit spread over the whole recorded path that led to the candidate;
 *  - minutes: computed from the event stream. A minute with at least one paid discovery event (`DISCOVERY_KINDS`;
 *    a novel screenshot alone does not count) pays 0.5, an idle or looping minute (no paid discovery) −0.5. Raw minutes pay nothing: externally sent `productive-minute` /
 *    `idle-minute` events pay 0 and only advance the clock;
 *  - milestones and completed scenarios: once per run (by key);
 *  - no change (−0.25) and left the app (−1): at most once per step; each model call −0.05.
 *
 * Credit assignment: a paid amount goes to the step's ranking keys (L1–L4), and a positive amount also goes, with
 * a discount, to the keys of the 5 previous steps (penalties stay with the step that caused them). Per-L1-key slot
 * totals and the whole-ledger campaign total (L0 arm, per device-minute) are kept and credited at `finish()`.
 */

export const REWARD_EVENT_KINDS = [
  'new-cell', 'new-route-run', 'new-route-ever', 'new-feature-area', 'new-api-op-run', 'new-api-op-ever',
  'novel-screenshot', 'candidate-finding-e0', 'candidate-finding-e1', 'confirmed-finding-e2', 'confirmed-finding-e3',
  'accepted-finding-e5', 'dismissed-finding', 'productive-minute', 'idle-minute', 'milestone', 'scenario-complete',
  'no-change', 'left-app', 'model-call',
] as const;
export type RewardEventKind = typeof REWARD_EVENT_KINDS[number];

export const REWARD_RANK_LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4'] as const;
export type RewardRankLevel = typeof REWARD_RANK_LEVELS[number];

export type RewardSource =
  | 'route-log' | 'semantics' | 'network-tap' | 'backend-log' | 'image-hash' | 'check' | 'reproducer' | 'board' | 'ledger'
  | 'driver' | 'usage-meter' | 'scenario';

/** How the explorer reached the screen an event is about. Only `tap` (any user-like input) earns route rewards. */
export type RewardVia = 'tap' | 'navigate' | 'recipe' | 'relaunch' | 'deep-link';

/**
 * Structurally a superset of the seam's `RewardObservation` (`packages/worker/src/engines/flutter/explore-driver.ts`):
 * every seam observation is a valid ledger observation; the extra fields are optional.
 */
export type RewardObservation = {
  kind: RewardEventKind;
  step: number;
  source: RewardSource;
  /** Dedup key (state id, route, `METHOD /path/:id`, finding signature, image hash...). Required by dedup kinds. */
  key?: string;
  creditKeys?: Partial<Record<RewardRankLevel, string>>;
  /** How the screen was reached; `navigate`/`deep-link`/`recipe`/`relaunch` never pay for routes or areas. */
  via?: RewardVia;
  /** Route the event belongs to (screenshot caps per route). */
  route?: string;
  /** Monotonic driver clock (ms). Drives the productive/idle minute accounting. */
  atMs?: number;
  /** Explicit step path for deferred finding credit (otherwise the path recorded up to the candidate step). */
  path?: number[];
};

const deepFreeze = <T>(o: T): T => {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
};

/** The locked starting weights (Appendix A). Changed only through X7 experiments judged on outside measures. */
export const REWARD_V2_WEIGHTS = deepFreeze({
  version: 'reward-v2.0',
  pay: {
    'new-cell': 1,
    'new-route-run': 2,
    'new-route-ever': 6,
    'new-feature-area': 3,
    'new-api-op-run': 0.25,
    'new-api-op-ever': 1,
    'novel-screenshot': 0.2,
    'candidate-finding-e0': 0.5,
    'candidate-finding-e1': 1,
    'confirmed-finding-e2': 8,
    'confirmed-finding-e3': 4,
    'accepted-finding-e5': 16,
    'dismissed-finding': -8,
    'productive-minute': 0.5,
    'idle-minute': -0.5,
    'milestone': 2,
    'scenario-complete': 5,
    'no-change': -0.25,
    'left-app': -1,
    'model-call': -0.05,
  } satisfies Record<RewardEventKind, number>,
  caps: {apiOpsPerStepPerKind: 4, screenshotsPerStep: 1, screenshotsPerRoutePerBuild: 6, candidatesPerStep: 2},
  credit: {window: 5, decay: 0.5, maxPathSteps: 200},
  minuteMs: 60_000,
} as const);
export type RewardWeights = typeof REWARD_V2_WEIGHTS;

/**
 * Kinds whose paid amount makes a minute productive. A novel screenshot alone does not: otherwise one animated
 * frame a minute would buy +0.5 per minute (screenshot spam; found by the I1 property tests).
 */
export const DISCOVERY_KINDS: ReadonlySet<RewardEventKind> = new Set<RewardEventKind>([
  'new-cell', 'new-route-run', 'new-route-ever', 'new-feature-area', 'new-api-op-run', 'new-api-op-ever',
  'candidate-finding-e0', 'candidate-finding-e1', 'confirmed-finding-e2', 'confirmed-finding-e3', 'accepted-finding-e5',
  'milestone', 'scenario-complete',
]);

type Scope = 'run' | 'build' | 'campaign' | 'ever';

/** How each kind is handled; `satisfies` makes a kind without a handler a compile error. */
export const REWARD_HANDLERS = deepFreeze({
  'new-cell': {handler: 'dedup', scope: 'build'},
  'new-route-run': {handler: 'route', scope: 'run'},
  'new-route-ever': {handler: 'route', scope: 'ever'},
  'new-feature-area': {handler: 'route', scope: 'campaign'},
  'new-api-op-run': {handler: 'api-op', scope: 'run'},
  'new-api-op-ever': {handler: 'api-op', scope: 'ever'},
  'novel-screenshot': {handler: 'screenshot', scope: 'build'},
  'candidate-finding-e0': {handler: 'candidate', scope: 'build'},
  'candidate-finding-e1': {handler: 'candidate', scope: 'build'},
  'confirmed-finding-e2': {handler: 'deferred', scope: 'ever'},
  'confirmed-finding-e3': {handler: 'deferred', scope: 'ever'},
  'accepted-finding-e5': {handler: 'deferred', scope: 'ever'},
  'dismissed-finding': {handler: 'deferred', scope: 'ever'},
  'productive-minute': {handler: 'raw-minute', scope: 'run'},
  'idle-minute': {handler: 'raw-minute', scope: 'run'},
  'milestone': {handler: 'dedup', scope: 'run'},
  'scenario-complete': {handler: 'dedup', scope: 'run'},
  'no-change': {handler: 'per-step', scope: 'run'},
  'left-app': {handler: 'per-step', scope: 'run'},
  'model-call': {handler: 'always', scope: 'run'},
} as const satisfies Record<RewardEventKind, {handler: string; scope: Scope}>);
export type RewardHandler = typeof REWARD_HANDLERS[RewardEventKind]['handler'];

export type RewardMemoryJson = {version: 1; sets: Record<string, string[]>; counts: Record<string, number>};

/**
 * Dedup memory: run-, build-, campaign- and ever-scoped keys. Run scopes are keyed by `runId`, so a ledger recreated
 * for the same run (worker restart) keeps its run dedup; give every run its own `runId` when memory is shared, and
 * `forget('run:<id>')` once a run is over. Plain JSON so it can be stored with the world graph or on the coordinator.
 */
export class RewardMemory {
  private readonly sets = new Map<string, Set<string>>();
  private readonly counts = new Map<string, number>();
  has(scope: string, key: string) { return this.sets.get(scope)?.has(key) ?? false; }
  add(scope: string, key: string) {
    let s = this.sets.get(scope);
    if (!s) this.sets.set(scope, (s = new Set()));
    s.add(key);
  }
  /** Drop a whole scope (sets and counters), e.g. a finished run. */
  forget(scope: string) {
    this.sets.delete(scope);
    for (const k of [...this.counts.keys()]) if (k.startsWith(`${scope}\u0000`)) this.counts.delete(k);
  }
  count(scope: string, key: string) { return this.counts.get(`${scope}\u0000${key}`) ?? 0; }
  inc(scope: string, key: string, by = 1) { const k = `${scope}\u0000${key}`; this.counts.set(k, (this.counts.get(k) ?? 0) + by); }
  toJSON(): RewardMemoryJson {
    return {
      version: 1,
      sets: Object.fromEntries([...this.sets].map(([k, v]) => [k, [...v].sort()])),
      counts: Object.fromEntries([...this.counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    };
  }
  static fromJSON(json: unknown): RewardMemory {
    const m = new RewardMemory();
    const j = json as Partial<RewardMemoryJson> | null;
    if (!j || j.version !== 1) return m;
    for (const [scope, keys] of Object.entries(j.sets ?? {})) if (Array.isArray(keys)) for (const k of keys) if (typeof k === 'string') m.add(scope, k);
    for (const [k, n] of Object.entries(j.counts ?? {})) if (Number.isFinite(n) && n > 0) m.counts.set(k, Math.floor(n));
    return m;
  }
}

export type RewardLedgerEntry = {step: number; kind: RewardEventKind; key?: string; paid: number; note?: string};
export type CreditFn = (level: RewardRankLevel, key: string, reward: number) => void;

export type RewardLedgerOptions = {
  runId?: string;
  buildId?: string;
  campaignId?: string;
  /** L0 arm of this slot (campaign planner); credited with reward per device-minute at `finish()`. */
  arm?: string;
  /** Shared dedup memory (build/campaign/ever scopes). Default: fresh. */
  memory?: RewardMemory;
  weights?: RewardWeights;
  /** Receives every credit (wire it to `Ranker.credit`). */
  onCredit?: CreditFn;
  /** Keep at most this many log entries (oldest dropped; counts in `summary()` stay exact). */
  maxLog?: number;
};

export type RewardSummary = {
  version: string;
  total: number;
  byKind: Record<string, {events: number; paid: number}>;
  minutes: {productive: number; idle: number};
  ignored: Record<string, number>;
  /** Slot totals per L1 key (frontier choice) and the L0 arm total. */
  slots: Record<string, number>;
  arm?: string;
  deviceMinutes: number;
  perDeviceMinute: number;
};

const round = (n: number) => Math.round(n * 1e6) / 1e6;

export class RewardLedger {
  readonly weights: RewardWeights;
  readonly memory: RewardMemory;
  private readonly perStep = new Map<string, number>();
  private readonly stepKeys = new Map<number, Partial<Record<RewardRankLevel, string>>>();
  private readonly steps: number[] = [];
  private readonly candidateAt = new Map<string, number>();
  private readonly log: RewardLedgerEntry[] = [];
  private readonly byKind: Record<string, {events: number; paid: number}> = {};
  private readonly ignored: Record<string, number> = {};
  private readonly slotTotals = new Map<string, number>();
  private readonly creditTotals = new Map<string, {n: number; sum: number}>();
  private sum = 0;
  private minuteStart: number | undefined;
  private lastAt: number | undefined;
  private minuteProductive = false;
  private minuteHadEvents = false;
  private productiveMinutes = 0;
  private idleMinutes = 0;
  private finished = false;
  private readonly scopeId: Record<Scope, string>;

  constructor(private readonly opts: RewardLedgerOptions = {}) {
    this.weights = opts.weights ?? REWARD_V2_WEIGHTS;
    this.memory = opts.memory ?? new RewardMemory();
    this.scopeId = {run: `run:${opts.runId ?? 'run'}`, build: `build:${opts.buildId ?? 'build'}`, campaign: `campaign:${opts.campaignId ?? 'campaign'}`, ever: 'ever'};
  }

  total(): number { return round(this.sum); }

  entries(): readonly RewardLedgerEntry[] { return this.log; }

  /** Accumulated credit per `level|key` (for reports and ablations). */
  credits(): {level: RewardRankLevel; key: string; n: number; sum: number}[] {
    return [...this.creditTotals].map(([k, v]) => {
      const i = k.indexOf('|');
      return {level: k.slice(0, i) as RewardRankLevel, key: k.slice(i + 1), n: v.n, sum: round(v.sum)};
    });
  }

  observe(event: RewardObservation): number {
    if (!REWARD_HANDLERS[event.kind as RewardEventKind]) { this.bump(this.ignored, 'unknown-kind'); return 0; }
    if (!Number.isFinite(event.step)) { this.bump(this.ignored, 'bad-step'); return 0; }
    let paid = this.tick(event.atMs);
    this.rememberStep(event.step, event.creditKeys);
    const {amount, note} = this.decide(event);
    this.record(event, amount, note);
    if (amount !== 0) {
      this.sum += amount;
      if (DISCOVERY_KINDS.has(event.kind) && amount > 0) this.minuteProductive = true;
      if (this.handler(event.kind) === 'deferred') this.creditPath(event, amount);
      else this.creditStep(event.step, amount);
    }
    this.minuteHadEvents = true;
    paid += amount;
    return round(paid);
  }

  /** Close the clock at `atMs` (or the last event time), pay the last partial minute, credit slot and campaign totals. */
  finish(atMs?: number): RewardSummary {
    if (!this.finished) {
      this.finished = true;
      this.tick(atMs);
      const w = this.weights;
      if (this.minuteStart !== undefined && this.lastAt !== undefined) {
        const elapsed = this.lastAt - this.minuteStart;
        if (this.minuteProductive) this.payMinute(true);
        else if (elapsed >= w.minuteMs / 2) this.payMinute(false);
      }
      for (const [key, total] of this.slotTotals) this.emit('L1', key, round(total));
      if (this.opts.arm) this.emit('L0', this.opts.arm, this.perDeviceMinute());
    }
    return this.summary();
  }

  summary(): RewardSummary {
    return {
      version: this.weights.version,
      total: this.total(),
      byKind: structuredClone(this.byKind),
      minutes: {productive: this.productiveMinutes, idle: this.idleMinutes},
      ignored: {...this.ignored},
      slots: Object.fromEntries([...this.slotTotals].map(([k, v]) => [k, round(v)])),
      arm: this.opts.arm,
      deviceMinutes: round(this.deviceMinutes()),
      perDeviceMinute: this.perDeviceMinute(),
    };
  }

  private deviceMinutes() {
    if (this.minuteStart === undefined || this.lastAt === undefined) return 0;
    return (this.productiveMinutes + this.idleMinutes) + (this.finished ? 0 : (this.lastAt - this.minuteStart) / this.weights.minuteMs);
  }

  private perDeviceMinute() {
    return round(this.sum / Math.max(1, this.deviceMinutes()));
  }

  private handler(kind: RewardEventKind): RewardHandler { return REWARD_HANDLERS[kind].handler; }

  private decide(e: RewardObservation): {amount: number; note?: string} {
    const w = this.weights;
    const pay = w.pay[e.kind];
    const {handler, scope} = REWARD_HANDLERS[e.kind];
    const key = typeof e.key === 'string' && e.key.length ? e.key : undefined;
    const scopeId = this.scopeId[scope];
    switch (handler) {
      case 'always':
        return {amount: pay};
      case 'per-step':
        return this.stepCap(`${e.kind}`, e.step, 1) ? {amount: pay} : {amount: 0, note: 'cap-step'};
      case 'raw-minute':
        return {amount: 0, note: 'raw-minute'};
      case 'dedup': {
        if (!key) return {amount: 0, note: 'no-key'};
        return this.claim(scope, scopeId, `${e.kind}:${key}`) ? {amount: pay} : {amount: 0, note: 'dup'};
      }
      case 'route': {
        if (!key) return {amount: 0, note: 'no-key'};
        if (e.via && e.via !== 'tap') return {amount: 0, note: 'via-' + e.via};
        return this.claim(scope, scopeId, `${e.kind}:${key}`) ? {amount: pay} : {amount: 0, note: 'dup'};
      }
      case 'api-op': {
        if (!key) return {amount: 0, note: 'no-key'};
        if (this.seen(scope, scopeId, `${e.kind}:${key}`)) return {amount: 0, note: 'dup'};
        if (!this.stepCap(e.kind, e.step, w.caps.apiOpsPerStepPerKind)) return {amount: 0, note: 'cap-step'};
        this.claim(scope, scopeId, `${e.kind}:${key}`);
        return {amount: pay};
      }
      case 'screenshot': {
        if (!key) return {amount: 0, note: 'no-key'};
        const route = e.route ?? '/unknown';
        if (this.seen(scope, scopeId, `shot:${route}:${key}`)) return {amount: 0, note: 'dup'};
        if (this.memory.count(scopeId, `shots:${route}`) >= w.caps.screenshotsPerRoutePerBuild) return {amount: 0, note: 'cap-route'};
        if (!this.stepCap('shot', e.step, w.caps.screenshotsPerStep)) return {amount: 0, note: 'cap-step'};
        this.claim(scope, scopeId, `shot:${route}:${key}`);
        this.memory.inc(scopeId, `shots:${route}`);
        return {amount: pay};
      }
      case 'candidate': {
        if (!key) return {amount: 0, note: 'no-key'};
        const paidKey = `cand-paid:${key}`;
        const already = this.memory.count(scopeId, paidKey) / 1000;
        const due = round(pay - already);
        if (due <= 0) return {amount: 0, note: 'repeat'};
        if (!this.stepCap('candidate', e.step, w.caps.candidatesPerStep)) return {amount: 0, note: 'cap-step'};
        // Amount already paid for this signature is kept in thousandths so E0→E1 upgrades pay only the difference.
        this.memory.inc(scopeId, paidKey, Math.round(due * 1000));
        if (!this.candidateAt.has(key)) this.candidateAt.set(key, e.step);
        return {amount: due};
      }
      case 'deferred': {
        if (!key) return {amount: 0, note: 'no-key'};
        return this.claim(scope, scopeId, `${e.kind}:${key}`) ? {amount: pay} : {amount: 0, note: 'dup'};
      }
    }
  }

  private seen(_scope: Scope, scopeId: string, key: string) {
    return this.memory.has(scopeId, key);
  }

  /** Mark a key paid in its scope; false when it already was. */
  private claim(scope: Scope, scopeId: string, key: string): boolean {
    if (this.seen(scope, scopeId, key)) return false;
    this.memory.add(scopeId, key);
    return true;
  }

  private stepCap(group: string, step: number, cap: number): boolean {
    const k = `${group}@${step}`;
    const n = this.perStep.get(k) ?? 0;
    if (n >= cap) return false;
    this.perStep.set(k, n + 1);
    return true;
  }

  private rememberStep(step: number, keys?: Partial<Record<RewardRankLevel, string>>) {
    if (this.steps[this.steps.length - 1] !== step && !this.stepKeys.has(step)) {
      this.steps.push(step);
      if (this.steps.length > this.weights.credit.maxPathSteps) {
        const dropped = this.steps.shift()!;
        this.stepKeys.delete(dropped);
      }
      this.stepKeys.set(step, {});
      // Per-step cap counters only matter for the current step.
      if (this.perStep.size > 256) for (const k of [...this.perStep.keys()]) if (!k.endsWith(`@${step}`)) this.perStep.delete(k);
    }
    if (keys) Object.assign(this.stepKeys.get(step) ?? {}, keys);
  }

  private creditStep(step: number, amount: number) {
    const keys = this.stepKeys.get(step) ?? {};
    for (const level of ['L1', 'L2', 'L3', 'L4'] as const) if (keys[level]) this.emit(level, keys[level]!, amount);
    if (keys.L1) this.slotTotals.set(keys.L1, (this.slotTotals.get(keys.L1) ?? 0) + amount);
    if (amount <= 0) return;
    const {window, decay} = this.weights.credit;
    const idx = this.steps.lastIndexOf(step);
    for (let i = 1; i <= window && idx - i >= 0; i++) {
      const prev = this.stepKeys.get(this.steps[idx - i]) ?? {};
      const share = round(amount * Math.pow(decay, i));
      for (const level of ['L2', 'L3', 'L4'] as const) if (prev[level]) this.emit(level, prev[level]!, share);
    }
  }

  /** Deferred credit: an equal share to every step of the path that produced the candidate. */
  private creditPath(e: RewardObservation, amount: number) {
    const at = e.key ? this.candidateAt.get(e.key) : undefined;
    const path = e.path?.length ? e.path : at !== undefined ? this.steps.filter((s) => s <= at) : [];
    if (!path.length) {
      for (const level of ['L1', 'L2', 'L3', 'L4'] as const) if (e.creditKeys?.[level]) this.emit(level, e.creditKeys[level]!, amount);
      return;
    }
    const share = round(amount / path.length);
    for (const s of path) {
      const keys = this.stepKeys.get(s) ?? {};
      for (const level of ['L2', 'L3', 'L4'] as const) if (keys[level]) this.emit(level, keys[level]!, share);
      if (keys.L1) this.slotTotals.set(keys.L1, (this.slotTotals.get(keys.L1) ?? 0) + share);
    }
  }

  private emit(level: RewardRankLevel, key: string, reward: number) {
    const k = `${level}|${key}`;
    const t = this.creditTotals.get(k) ?? {n: 0, sum: 0};
    t.n += 1;
    t.sum += reward;
    this.creditTotals.set(k, t);
    this.opts.onCredit?.(level, key, reward);
  }

  /** Advance the minute clock; returns minute rewards paid by closing minutes. */
  private tick(atMs: number | undefined): number {
    if (atMs === undefined || !Number.isFinite(atMs)) return 0;
    if (this.minuteStart === undefined) { this.minuteStart = atMs; this.lastAt = atMs; return 0; }
    if (atMs < (this.lastAt ?? atMs)) { this.bump(this.ignored, 'clock-backwards'); return 0; }
    this.lastAt = atMs;
    const m = this.weights.minuteMs;
    let paid = 0;
    while (atMs - this.minuteStart >= m) {
      paid += this.payMinute(this.minuteProductive);
      this.minuteStart += m;
      this.minuteProductive = false;
      this.minuteHadEvents = false;
    }
    return paid;
  }

  private payMinute(productive: boolean): number {
    const amount = productive ? this.weights.pay['productive-minute'] : this.weights.pay['idle-minute'];
    if (productive) this.productiveMinutes++; else this.idleMinutes++;
    this.sum += amount;
    const kind: RewardEventKind = productive ? 'productive-minute' : 'idle-minute';
    this.bump(this.byKind, kind, amount);
    this.pushLog({step: this.steps[this.steps.length - 1] ?? 0, kind, paid: amount, note: this.minuteHadEvents ? 'ledger' : 'ledger-no-events'});
    const l1 = this.stepKeys.get(this.steps[this.steps.length - 1])?.L1;
    if (l1) this.slotTotals.set(l1, (this.slotTotals.get(l1) ?? 0) + amount);
    return amount;
  }

  private record(e: RewardObservation, paid: number, note?: string) {
    this.bump(this.byKind, e.kind, paid);
    if (note) this.bump(this.ignored, note);
    this.pushLog({step: e.step, kind: e.kind, key: e.key, paid, note});
  }

  private pushLog(entry: RewardLedgerEntry) {
    this.log.push(entry);
    const max = this.opts.maxLog ?? 5000;
    if (this.log.length > max) this.log.splice(0, this.log.length - max);
  }

  private bump(target: Record<string, any>, k: string, paid?: number) {
    if (paid === undefined) { target[k] = (target[k] ?? 0) + 1; return; }
    const t = (target[k] ??= {events: 0, paid: 0});
    t.events += 1;
    t.paid = round(t.paid + paid);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// X3.5 — Intelligence Index.
// ---------------------------------------------------------------------------------------------------------------

export type IntelligenceInputs = {
  /** Held-out plants found at E2+ ÷ held-out plants (0..1). */
  heldOutRecall: number;
  /** True findings ÷ all findings at E2+, decoys counted as false alarms (0..1). */
  precision: number;
  routesPerDeviceHour: number;
  confirmedDefectsPerDeviceHour: number;
  /** Cost per device-hour (USD-equivalent model spend plus any device cost unit the caller chooses; lower is better). */
  costPerDeviceHour: number;
};

export type IntelligenceIndexResult = {index: number; components: Record<keyof IntelligenceInputs, number>; epsilon: Record<keyof IntelligenceInputs, number>};

/**
 * Additive smoothing per component, in that component's own unit, applied to both numerator and denominator:
 * ratio = (x + ε) / (b + ε) (cost inverted: (b + ε) / (x + ε)). It keeps the index finite and > 0 when a
 * component is zero (a zero recall pulls the index down hard but does not make it 0 or NaN), and makes a component
 * that is zero in both runs count as "no change" (ratio 1). Ratios are clamped to [1/100, 100] so one component
 * cannot dominate the geometric mean. Baseline vs itself is exactly 1.
 */
export const INTELLIGENCE_EPSILON: Readonly<Record<keyof IntelligenceInputs, number>> = Object.freeze({
  heldOutRecall: 0.01,
  precision: 0.01,
  routesPerDeviceHour: 0.1,
  confirmedDefectsPerDeviceHour: 0.01,
  costPerDeviceHour: 0.01,
});
const INDEX_CLAMP = 100;

export function intelligenceIndex(current: IntelligenceInputs, baseline: IntelligenceInputs, epsilon: Partial<Record<keyof IntelligenceInputs, number>> = {}): IntelligenceIndexResult {
  const eps = {...INTELLIGENCE_EPSILON, ...epsilon};
  const keys = Object.keys(INTELLIGENCE_EPSILON) as (keyof IntelligenceInputs)[];
  const components = {} as Record<keyof IntelligenceInputs, number>;
  let logSum = 0;
  for (const k of keys) {
    const x = current[k], b = baseline[k], e = eps[k];
    if (!Number.isFinite(x) || !Number.isFinite(b) || x < 0 || b < 0) throw Error(`intelligenceIndex: ${k} must be a finite number >= 0`);
    if (!Number.isFinite(e) || e <= 0) throw Error(`intelligenceIndex: epsilon for ${k} must be > 0`);
    if ((k === 'heldOutRecall' || k === 'precision') && (x > 1 || b > 1)) throw Error(`intelligenceIndex: ${k} is a fraction in [0, 1]`);
    const raw = k === 'costPerDeviceHour' ? (b + e) / (x + e) : (x + e) / (b + e);
    const ratio = Math.min(INDEX_CLAMP, Math.max(1 / INDEX_CLAMP, raw));
    components[k] = round(ratio);
    logSum += Math.log(ratio);
  }
  return {index: round(Math.exp(logSum / keys.length)), components, epsilon: eps};
}

// ---------------------------------------------------------------------------------------------------------------
// Learned statistics shared through the coordinator (`learn_stats`, X3.3).
// ---------------------------------------------------------------------------------------------------------------

export type LearnStat = {level: RewardRankLevel; key: string; n: number; mean: number};
export const LEARN_STAT_KEY_MAX = 300;

export function isLearnStat(v: unknown): v is LearnStat {
  const s = v as LearnStat;
  return !!s && typeof s === 'object' && (REWARD_RANK_LEVELS as readonly string[]).includes(s.level) && typeof s.key === 'string'
    && s.key.length > 0 && s.key.length <= LEARN_STAT_KEY_MAX && !s.key.includes('\u0000')
    && Number.isFinite(s.n) && s.n >= 0 && Number.isFinite(s.mean);
}

/** Pooled merge: counts add, means are count-weighted. Order-independent; zero-count entries keep the other mean. */
export function mergeLearnStat(a: LearnStat | undefined, b: LearnStat): LearnStat {
  if (!a) return {...b};
  const n = a.n + b.n;
  return {level: b.level, key: b.key, n, mean: n > 0 ? (a.n * a.mean + b.n * b.mean) / n : (a.mean + b.mean) / 2};
}

/** Merge several batches (e.g. deltas from many workers) into one list, one entry per (level, key), sorted. */
export function mergeLearnStats(...batches: readonly (readonly LearnStat[])[]): LearnStat[] {
  const out = new Map<string, LearnStat>();
  for (const batch of batches) for (const s of batch) {
    if (!isLearnStat(s)) continue;
    const k = `${s.level}|${s.key}`;
    out.set(k, mergeLearnStat(out.get(k), s));
  }
  return [...out.values()].sort((x, y) => (x.level + x.key < y.level + y.key ? -1 : 1));
}

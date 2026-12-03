/**
 * W10 X4.2 — evidence levels for the explorer's findings, the clean-room replay that promotes E1 → E2, and cards.
 *
 * The ladder itself (`packages/contracts/src/finding-rank.ts`, locked) decides the level from recorded evidence. This
 * module produces that evidence for every finding the explorer emits — the twelve check families, the driver's
 * defects (the crash classifier's `app-crash` / `app-anr`, keyboard occlusion, …) and the UI health fields — and never
 * decides a level itself:
 *
 *   E0  one signal: a check fired (`check`) or the driver reported a defect (`driver`).
 *   E1  a second, independent source: a screenshot taken while the finding's screen was still shown (`screenshot`),
 *       or a log (`crash-log`: the crash classifier attributed a logcat line to the app; on the fake and gym drivers the
 *       simulator's crash report stands in for that log).
 *   E2  the finding's recipe (every step since the run's clean start) replayed on a clean restore reproduced it on
 *       every run, `replaysPerCluster` runs (≥ 3), with zero model calls. "Reproduced" is decided by a fresh instance of
 *       the same deterministic checks and the driver's own defect reports during the replay (same signature or same
 *       root-cause cluster), never by the explorer.
 *   E3+ need a second device or path, a shrunk reproduction, a verified root cause or a developer: not produced here.
 *
 * How it hooks in without touching the core loops: `FindingRecorder.wrapDriver` is a pass-through proxy that keeps the
 * steps since the clean start (with each target's label, kind and control key) and takes the evidence screenshots;
 * `FindingRecorder.wrapChecks` wraps the run's `CheckRegistry` and records each finding with the recipe that led to it.
 * The replay (`promoteByReplay`) runs through the same `ExploreDriver` seam on any driver: the caller supplies the
 * clean room (a fresh fake or gym instance; on Android, clear the granted package and cold-launch).
 *
 * Budget: at most `maxClusters` clusters per run are replayed, each at most `replaysPerCluster` times (default 3);
 * a cluster stops at its first failed replay (3 of 3 can no longer happen). Recipes longer than `maxRecipeSteps` are
 * not replayed (they stay at E1, with the reason recorded). Rule that does not move: no model is called anywhere here.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  boardPartition, clusterKey, levelFor, type BoardCard, type EvidenceLevel, type EvidenceSource, type LadderEvidence, type RankedIncident, type RankSeverity,
  SEVERITY_WEIGHT, levelIndex,
} from '../../../../contracts/src/finding-rank.ts';
import {CheckRegistry, type CheckFinding, type DriverActResult, type DriverDefect, type DriverObservation, type ExploreDriver} from './explore-driver.ts';
import {normalizeRoute, type ExploreAction, type ExploreStepAction} from './explore-graph.ts';

// ---------------------------------------------------------------------------------------------------------------
// Config.
// ---------------------------------------------------------------------------------------------------------------

export type EvidenceConfig = {
  /** Clean-room replays per cluster (E2 needs all of them to reproduce). Clamped to [3, 10]: E2 means 3 of 3 or more. */
  replaysPerCluster?: number;
  /** Clusters replayed per run (highest severity first). 0 switches the replay off. Clamped to [0, 50]. */
  maxClusters?: number;
  /** Recipes longer than this are not replayed. Clamped to [1, 500]. */
  maxRecipeSteps?: number;
  /** Evidence screenshots per run (one per batch of new findings on the same screen). Clamped to [0, 50]. */
  maxEvidenceShots?: number;
  /**
   * Wall-clock budget for all replays of a run, in ms (0 = none). Checked before each cluster starts: a cluster in
   * progress finishes (its recipe length bounds it), later clusters are skipped with the reason recorded.
   */
  maxReplayMs?: number;
};

export const DEFAULT_EVIDENCE_CONFIG: Required<EvidenceConfig> = Object.freeze({replaysPerCluster: 3, maxClusters: 8, maxRecipeSteps: 120, maxEvidenceShots: 12, maxReplayMs: 0});

const clampInt = (v: number | undefined, lo: number, hi: number, d: number) => (v === undefined || !Number.isFinite(v) ? d : Math.min(hi, Math.max(lo, Math.trunc(v))));

export function resolveEvidenceConfig(c: EvidenceConfig = {}): Required<EvidenceConfig> {
  const d = DEFAULT_EVIDENCE_CONFIG;
  return {
    replaysPerCluster: clampInt(c.replaysPerCluster, 3, 10, d.replaysPerCluster),
    maxClusters: clampInt(c.maxClusters, 0, 50, d.maxClusters),
    maxRecipeSteps: clampInt(c.maxRecipeSteps, 1, 500, d.maxRecipeSteps),
    maxEvidenceShots: clampInt(c.maxEvidenceShots, 0, 50, d.maxEvidenceShots),
    maxReplayMs: clampInt(c.maxReplayMs, 0, 6 * 3_600_000, d.maxReplayMs),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Recipes.
// ---------------------------------------------------------------------------------------------------------------

/** The control a step acted on, as the replay re-locates it (never by the recorded id or position alone). */
export type RecipeTarget = {controlKey: string; kind: ExploreAction['kind']; label: string; hint: string; ordinal: number};

/** One step since the clean start. Typed secrets are never stored: `secretField` names the field to resolve at replay. */
export type RecipeStep =
  | {op: 'act'; action: ExploreStepAction; target?: RecipeTarget; secretField?: string}
  | {op: 'relaunch'}
  | {op: 'navigate'; route: string};

const SECRET_PLACEHOLDER = '[REDACTED]';

function recipeAction(step: ExploreStepAction): {action: ExploreStepAction; secret: boolean} {
  if (step.kind === 'type' && step.isSecret) return {action: {...step, text: SECRET_PLACEHOLDER, redactedText: SECRET_PLACEHOLDER}, secret: true};
  return {action: step, secret: false};
}

/** Human steps for a card (no secret, no data beyond control labels). */
export function recipeToHumanSteps(recipe: readonly RecipeStep[]): string[] {
  return ['Start from a clean install and launch the app', ...recipe.map((s) => {
    if (s.op === 'relaunch') return 'Relaunch the app';
    if (s.op === 'navigate') return `Open ${s.route}`;
    const a = s.action;
    const name = s.target?.label || s.target?.hint || ('label' in a ? a.label : '') || 'unlabelled control';
    switch (a.kind) {
      case 'tap': return `Tap "${name}"`;
      case 'double-tap': return `Double-tap "${name}"`;
      case 'long-press': return `Long-press "${name}"`;
      case 'type': return s.secretField ? `Type the account ${/pass/i.test(s.secretField) ? 'password' : 'identifier'} into "${name}"` : `Type "${a.text.slice(0, 60)}" into "${name}"`;
      case 'scroll': return `Scroll ${a.direction.toLowerCase()}`;
      case 'swipe': return `Swipe ${a.direction.toLowerCase()}`;
      case 'back': return 'Press back';
      case 'open-link': return `Open link ${a.url.slice(0, 120)}`;
      default: return a.kind.replace(/-/g, ' ');
    }
  })];
}

const recipeKey = (recipe: readonly RecipeStep[]) => crypto.createHash('sha256').update(JSON.stringify(recipe.map((s) => (s.op === 'act'
  ? [s.action.kind, s.target?.controlKey ?? ('direction' in s.action ? s.action.direction : ''), s.target?.ordinal ?? 0] : [s.op, s.op === 'navigate' ? s.route : ''])))).digest('hex').slice(0, 16);

// ---------------------------------------------------------------------------------------------------------------
// Ladder findings.
// ---------------------------------------------------------------------------------------------------------------

export type FindingOrigin = 'check' | 'driver-defect' | 'report';

export type ReplayAttempt = {attempt: number; reproduced: boolean; failedAt: number | null; reason: string; steps: number; modelCalls: 0};

export type LadderFinding = {
  /** The finding's signature (stable across runs). */
  id: string;
  signature: string;
  family: string;
  route: string | null;
  message: string;
  severity: RankSeverity;
  origin: FindingOrigin;
  clusterKey: string;
  deviceId: string;
  /** Recorder step count (acts and relaunches since the clean start) when first seen. */
  firstStep: number;
  sightings: number;
  /** Steps since the clean start up to and including the one that raised it; null = not replayable. */
  recipe: RecipeStep[] | null;
  recipeNote?: string;
  screenshotRefs: string[];
  logRefs: string[];
  evidence: LadderEvidence[];
  level: EvidenceLevel;
  replay?: {runs: number; reproduced: number; modelCalls: 0; attempts: ReplayAttempt[]; cleanRoom: string};
  /** Ref of the quarantined replay file, when one was written. */
  replayRef?: string;
};

const CHECK_SEVERITY: Record<CheckFinding['severity'], RankSeverity> = {critical: 'P0', high: 'P1', medium: 'P2', low: 'P3'};
/** Driver defect classes produced only after the crash classifier attributed a log line to the app (or its simulator stand-in). */
export const CRASH_LOG_CLASSES: ReadonlySet<string> = new Set(['app-crash', 'app-anr']);

const relevel = (f: LadderFinding) => { f.level = levelFor({evidence: f.evidence, firstDeviceId: f.deviceId}); return f; };

/** A driver result that carries the driver's crash report (classified logcat on Android; the simulator's report on fake/gym). */
const crashReported = (r: DriverActResult | undefined) =>
  !!r && ((r.defects ?? []).some((d) => CRASH_LOG_CLASSES.has(d.defectClass)) || (r.leftApp === true && r.reason === 'app-crashed'));

// ---------------------------------------------------------------------------------------------------------------
// Recorder: a pass-through driver proxy plus a check-registry wrapper.
// ---------------------------------------------------------------------------------------------------------------

export type FindingRecorderOptions = {
  deviceId?: string;
  config?: EvidenceConfig;
  /** Where evidence screenshots are written (drivers with `saveScreenshot`); absent: `screenshot()` is only referenced. */
  shotDir?: string;
};

export class FindingRecorder {
  readonly config: Required<EvidenceConfig>;
  private readonly path: RecipeStep[] = [];
  private readonly byId = new Map<string, LadderFinding>();
  private readonly obsAt = new WeakMap<object, number>();
  private readonly resultAt = new WeakMap<object, {len: number; crash: boolean}>();
  private pending: LadderFinding[] = [];
  private lastObs: DriverObservation | undefined;
  private driver: ExploreDriver | undefined;
  private shots = 0;
  deviceId: string;

  constructor(private readonly opts: FindingRecorderOptions = {}) {
    this.config = resolveEvidenceConfig(opts.config);
    this.deviceId = opts.deviceId ?? 'device';
  }

  /** Steps recorded since the clean start. */
  get steps(): number { return this.path.length; }

  /**
   * Wrap the run's driver. Every member passes through unchanged; `observe`, `act`, `relaunch` and `navigate` are
   * also recorded, and pending evidence screenshots are taken before the next call that could change the screen.
   */
  wrapDriver<T extends ExploreDriver>(driver: T): T {
    this.driver = driver;
    if (!this.opts.deviceId) this.deviceId = driver.deviceId;
    const rec = this;
    return new Proxy(driver, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        if (prop === 'observe') return async (...a: unknown[]) => {
          await rec.flush();
          const o = await v.apply(target, a) as DriverObservation;
          rec.lastObs = o;
          if (o && typeof o === 'object') rec.obsAt.set(o, rec.path.length);
          return o;
        };
        if (prop === 'act') return async (step: ExploreStepAction, t: ExploreAction | undefined, ...rest: unknown[]) => {
          await rec.flush();
          rec.recordAct(step, t);
          const r = await v.apply(target, [step, t, ...rest]) as DriverActResult;
          if (r && typeof r === 'object') {
            rec.resultAt.set(r, {len: rec.path.length, crash: crashReported(r)});
            for (const d of r.defects ?? []) rec.recordDefect(d);
          }
          return r;
        };
        if (prop === 'relaunch') return async (...a: unknown[]) => {
          await rec.flush();
          rec.path.push({op: 'relaunch'});
          return v.apply(target, a);
        };
        if (prop === 'navigate') return async (route: string, ...a: unknown[]) => {
          await rec.flush();
          const r = await v.apply(target, [route, ...a]) as {navigated?: boolean} | undefined;
          if (r?.navigated) rec.path.push({op: 'navigate', route});
          return r;
        };
        return v.bind(target);
      },
      set(target, prop, value) { return Reflect.set(target, prop, value, target); },
    });
  }

  /** Wrap the run's check registry: same checks, same results; each finding is also recorded with its recipe. */
  wrapChecks(inner: CheckRegistry): CheckRegistry {
    return new RecordingCheckRegistry(inner, this);
  }

  private recordAct(step: ExploreStepAction, t: ExploreAction | undefined) {
    if (step.kind === 'relaunch') { this.path.push({op: 'relaunch'}); return; }
    const {action, secret} = recipeAction(step);
    const live = this.lastObs?.actions ?? [];
    const target = t ?? ('actionId' in step ? live.find((a) => a.id === step.actionId) : undefined);
    const recipeTarget: RecipeTarget | undefined = target ? {
      controlKey: target.controlKey, kind: target.kind, label: target.label, hint: target.hint,
      ordinal: Math.max(0, live.filter((a) => a.controlKey === target.controlKey).findIndex((a) => a.id === target.id)),
    } : undefined;
    this.path.push({op: 'act', action, ...(recipeTarget ? {target: recipeTarget} : {}), ...(secret ? {secretField: [...new Set([target?.label, target?.hint].filter(Boolean))].join(' ') || 'secret'} : {})});
  }

  private recordDefect(d: DriverDefect) {
    const route = d.route ? normalizeRoute(d.route) : null;
    const signals: LadderEvidence[] = [{kind: 'signal', source: 'driver', ref: d.signature, deviceId: this.deviceId}];
    if (CRASH_LOG_CLASSES.has(d.defectClass)) signals.push({kind: 'signal', source: 'crash-log', ref: 'driver-crash-report', deviceId: this.deviceId});
    this.add({family: d.defectClass, signature: d.signature, route, message: d.title, severity: d.severity, origin: 'driver-defect'}, this.path.length, signals, d.evidenceRef);
  }

  /** Record a check finding raised on an observation (`obs`) or an act result (`result`). */
  recordCheck(f: CheckFinding, at: {obs?: DriverObservation; result?: DriverActResult}) {
    const fromResult = at.result && typeof at.result === 'object' ? this.resultAt.get(at.result) : undefined;
    const len = fromResult?.len ?? (at.obs && typeof at.obs === 'object' ? this.obsAt.get(at.obs) : undefined) ?? this.path.length;
    const signals: LadderEvidence[] = [{kind: 'signal', source: 'check', ref: f.signature, deviceId: this.deviceId}];
    if (fromResult?.crash) signals.push({kind: 'signal', source: 'crash-log', ref: 'driver-crash-report', deviceId: this.deviceId});
    const route = f.route ? normalizeRoute(f.route) : null;
    this.add({family: f.family, signature: f.signature, route, message: f.message, severity: CHECK_SEVERITY[f.severity] ?? 'P2', origin: 'check'}, len, signals);
  }

  private add(f: {family: string; signature: string; route: string | null; message: string; severity: RankSeverity; origin: FindingOrigin}, len: number,
    signals: LadderEvidence[], shotRef?: string) {
    const recipe = this.path.slice(0, len);
    // An empty recipe is replayable too: the finding shows on the launch screen (restore, then observe).
    const replayable = recipe.length <= this.config.maxRecipeSteps;
    const pathKey = recipe.length ? recipeKey(recipe) : 'start';
    const prev = this.byId.get(f.signature);
    if (prev) {
      prev.sightings++;
      if (replayable && (!prev.recipe || recipe.length < prev.recipe.length)) { prev.recipe = recipe; prev.recipeNote = undefined; }
      if (prev.sightings <= 3) for (const s of signals) if (s.kind === 'signal') prev.evidence.push({...s, pathKey});
      relevel(prev);
      return;
    }
    const lf: LadderFinding = {
      id: f.signature, signature: f.signature, family: f.family, route: f.route, message: f.message.slice(0, 300), severity: f.severity, origin: f.origin,
      clusterKey: clusterKey({family: f.family, route: f.route, message: f.message}), deviceId: this.deviceId, firstStep: len, sightings: 1,
      recipe: replayable ? recipe : null,
      ...(replayable ? {} : {recipeNote: `recipe has ${recipe.length} steps (> maxRecipeSteps ${this.config.maxRecipeSteps})`}),
      screenshotRefs: [], logRefs: [],
      evidence: signals.map((s) => (s.kind === 'signal' ? {...s, pathKey} : s)),
      level: 'E0',
    };
    for (const s of signals) if (s.kind === 'signal' && s.source === 'crash-log' && s.ref) lf.logRefs.push(s.ref);
    if (shotRef) { lf.screenshotRefs.push(shotRef); lf.evidence.push({kind: 'signal', source: 'screenshot', ref: shotRef, deviceId: this.deviceId}); }
    // A finding that already has two independent sources (a crash report with its log) needs no screenshot for E1.
    else if (new Set(signals.map((s) => (s.kind === 'signal' ? s.source : s.kind))).size < 2) this.pending.push(lf);
    this.byId.set(f.signature, relevel(lf));
  }

  /** Take the pending evidence screenshot (findings raised on the screen still shown). Safe to call any time. */
  async flush(signal?: AbortSignal): Promise<void> {
    if (!this.pending.length) return;
    const batch = this.pending;
    this.pending = [];
    const d = this.driver;
    if (!d || this.shots >= this.config.maxEvidenceShots) return;
    this.shots++;
    let ref: string | undefined;
    try {
      const name = `evidence-${String(this.shots).padStart(2, '0')}-${batch[0].family.replace(/[^a-z0-9-]/gi, '_').slice(0, 30)}.png`;
      if (d.saveScreenshot && this.opts.shotDir) {
        const saved = await d.saveScreenshot(this.opts.shotDir, name, signal);
        ref = saved?.name;
      } else {
        const shot = await d.screenshot(signal);
        if (shot.ok) ref = this.opts.shotDir && shot.png ? writeShot(this.opts.shotDir, name, shot.png) : `shot:${normalizeRoute(shot.route ?? null)}#${this.shots}`;
      }
    } catch { ref = undefined; }
    if (!ref) return;
    for (const f of batch) {
      f.screenshotRefs.push(ref);
      f.evidence.push({kind: 'signal', source: 'screenshot', ref, deviceId: this.deviceId});
      relevel(f);
    }
  }

  /** Every recorded finding, levelled from its evidence (first seen first). */
  findings(): LadderFinding[] {
    return [...this.byId.values()].map(relevel);
  }
}

function writeShot(dir: string, name: string, png: Buffer): string {
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, name), png);
  return name;
}

/** Same checks, same results, in the same order; findings are recorded on the way out. */
export class RecordingCheckRegistry extends CheckRegistry {
  constructor(private readonly inner: CheckRegistry, private readonly recorder: FindingRecorder) { super(); }
  override register(check: Parameters<CheckRegistry['register']>[0]): this { this.inner.register(check); return this; }
  override list() { return this.inner.list(); }
  override observation(obs: DriverObservation, step: number): CheckFinding[] {
    const out = this.inner.observation(obs, step);
    for (const f of out) this.recorder.recordCheck(f, {obs});
    return out;
  }
  override act(step: ExploreStepAction, result: DriverActResult, before: DriverObservation, after: DriverObservation, index: number): CheckFinding[] {
    const out = this.inner.act(step, result, before, after, index);
    for (const f of out) this.recorder.recordCheck(f, {result});
    return out;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Report assertions that the recorder did not see (passes, audits): levelled from what they carry, never replayed.
// ---------------------------------------------------------------------------------------------------------------

export type ReportAssertion = {probe?: {location?: string; defectClass?: string; surface?: string}; signature?: string; title?: string; severity?: string; status?: string; evidenceRefs?: string[]};

const SEVERITIES = new Set<RankSeverity>(['P0', 'P1', 'P2', 'P3', 'critical', 'high', 'medium', 'low']);

/**
 * One ladder finding per failed report assertion: the recorder's record when it saw the same signature (it carries the
 * recipe and the replay), else a record built from the assertion alone (one signal from its detector, a second when
 * it carries a screenshot ref; no recipe, so it is never replayed and stays at E1 at most).
 */
export function levelReportFindings(assertions: readonly ReportAssertion[], recorded: readonly LadderFinding[], deviceId: string): LadderFinding[] {
  const bySig = new Map(recorded.map((f) => [f.signature, f]));
  const out: LadderFinding[] = [];
  const seen = new Set<string>();
  for (const a of assertions) {
    if (a.status && a.status !== 'failed') continue;
    const signature = String(a.signature ?? '');
    const family = String(a.probe?.defectClass ?? 'unknown');
    const key = `${family}|${signature}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const hit = bySig.get(signature);
    if (hit) { out.push(hit); continue; }
    const route = a.probe?.surface && a.probe.surface !== 'api' && a.probe.location ? normalizeRoute(a.probe.location) : null;
    const message = String(a.title ?? signature).slice(0, 300);
    const source: EvidenceSource = CRASH_LOG_CLASSES.has(family) ? 'crash-log' : 'check';
    const shots = (a.evidenceRefs ?? []).filter((r) => /\.(png|jpe?g|webp)$/i.test(r));
    const evidence: LadderEvidence[] = [{kind: 'signal', source, ref: signature, deviceId}];
    for (const s of shots.slice(0, 1)) evidence.push({kind: 'signal', source: 'screenshot', ref: s, deviceId});
    out.push(relevel({
      id: signature || key, signature, family, route, message, severity: SEVERITIES.has(a.severity as RankSeverity) ? a.severity as RankSeverity : 'P2', origin: 'report',
      clusterKey: clusterKey({family, route, message}), deviceId, firstStep: -1, sightings: 1, recipe: null, recipeNote: 'report finding: no recorded recipe',
      screenshotRefs: shots, logRefs: [], evidence, level: 'E0',
    }));
  }
  // Recorded findings the report did not list (e.g. a check family the report does not echo) are kept too.
  for (const f of recorded) if (!out.includes(f)) out.push(f);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Replay: E1 → E2 through the ExploreDriver seam.
// ---------------------------------------------------------------------------------------------------------------

/** A clean restore: a fresh fake or gym instance, or on Android the granted package cleared and cold-launched. */
export interface CleanRoom {
  /** Human name (recorded with the replay evidence). */
  readonly name: string;
  /** Restore a clean app and return the driver to replay on (attempt is 0-based). */
  restore(attempt: number, signal?: AbortSignal): Promise<ExploreDriver>;
  /** Called after each attempt (close a fresh instance). */
  release?(driver: ExploreDriver): Promise<void>;
}

export type ReplayOptions = {
  /** Fresh checks for each replay (the same families the run used). */
  checks: () => CheckRegistry;
  /** Resolve a typed secret at replay time (the value is never stored or returned). */
  secret?: (field: string) => string | undefined;
  signal?: AbortSignal;
};

/** Locate a recorded target on the live screen: control key (and its ordinal), then kind + label + hint. */
export function locateTarget(t: RecipeTarget, live: readonly ExploreAction[]): ExploreAction | undefined {
  const byKey = live.filter((a) => a.controlKey === t.controlKey && a.enabled !== false);
  if (byKey.length) return byKey[Math.min(t.ordinal, byKey.length - 1)];
  const byLabel = live.filter((a) => a.kind === t.kind && a.label === t.label && a.hint === t.hint && a.enabled !== false);
  return byLabel.length ? byLabel[Math.min(t.ordinal, byLabel.length - 1)] : undefined;
}

function liveAction(s: Extract<RecipeStep, {op: 'act'}>, target: ExploreAction | undefined, secret?: (field: string) => string | undefined): ExploreStepAction | {error: string} {
  const a = s.action;
  if (!('actionId' in a)) return a;
  const base = target ? {actionId: target.id, label: target.label, center: target.center, ...(target.selector ? {selector: target.selector} : {})}
    : {actionId: a.actionId, label: a.label, center: a.center, ...(a.selector ? {selector: a.selector} : {})};
  if (a.kind === 'type') {
    if (s.secretField) {
      const v = secret?.(s.secretField);
      if (v === undefined) return {error: 'no value for a typed secret field'};
      return {kind: 'type', ...base, text: v, isSecret: true, redactedText: SECRET_PLACEHOLDER};
    }
    return {kind: 'type', ...base, text: a.text};
  }
  return {kind: a.kind, ...base};
}

/** Does a replay observation reproduce the target finding (same signature or same root-cause cluster)? */
const matches = (target: Pick<LadderFinding, 'signature' | 'clusterKey'>, f: {signature: string; family: string; route: string | null; message: string}) =>
  f.signature === target.signature || clusterKey({family: f.family, route: f.route ? normalizeRoute(f.route) : null, message: f.message}) === target.clusterKey;

/** Replay one recipe on a restored app. Stops as soon as the finding reproduces. No model call. */
export async function replayOnce(driver: ExploreDriver, finding: Pick<LadderFinding, 'signature' | 'clusterKey' | 'recipe'>, o: ReplayOptions, attempt = 0): Promise<ReplayAttempt> {
  const recipe = finding.recipe ?? [];
  const checks = o.checks();
  let reproduced = false;
  const seenChecks = (fs: CheckFinding[]) => { if (fs.some((f) => matches(finding, f))) reproduced = true; };
  const seenDefects = (r: DriverActResult) => {
    for (const d of r.defects ?? []) if (matches(finding, {signature: d.signature, family: d.defectClass, route: d.route, message: d.title})) reproduced = true;
  };
  const done = (failedAt: number | null, reason: string, steps: number): ReplayAttempt => ({attempt, reproduced, failedAt: reproduced ? null : failedAt, reason: reproduced ? 'reproduced' : reason, steps, modelCalls: 0});
  let obs = await driver.observe(o.signal);
  seenChecks(checks.observation(obs, 0));
  if (reproduced) return done(null, 'reproduced', 0);
  for (const [i, s] of recipe.entries()) {
    o.signal?.throwIfAborted();
    if (s.op === 'relaunch') {
      await driver.relaunch(o.signal);
    } else if (s.op === 'navigate') {
      const r = await driver.navigate?.(s.route, o.signal);
      if (!r?.navigated) return done(i, `could not open ${s.route}: ${r?.error ?? 'driver cannot navigate'}`, i);
    } else {
      const target = s.target ? locateTarget(s.target, obs.actions) : undefined;
      if (s.target && !target) return done(i, `control not located: ${s.target.kind} "${s.target.label || s.target.hint}"`, i);
      const action = liveAction(s, target, o.secret);
      if ('error' in action) return done(i, action.error, i);
      const before = obs;
      const r = await driver.act(action, target, o.signal);
      seenDefects(r);
      if (r.stop) return done(i, 'driver stopped (app not recoverable)', i + 1);
      obs = await driver.observe(o.signal);
      seenChecks(checks.observation(obs, i + 1));
      seenChecks(checks.act(action, r, before, obs, i + 1));
      if (reproduced) return done(null, 'reproduced', i + 1);
      continue;
    }
    obs = await driver.observe(o.signal);
    seenChecks(checks.observation(obs, i + 1));
    if (reproduced) return done(null, 'reproduced', i + 1);
  }
  return done(recipe.length, 'recipe ended without the finding', recipe.length);
}

export type ClusterReplay = {
  clusterKey: string;
  representativeId: string;
  family: string;
  route: string | null;
  severity: RankSeverity;
  recipeSteps: number;
  runs: number;
  reproduced: number;
  attempts: ReplayAttempt[];
  levelBefore: EvidenceLevel;
  levelAfter: EvidenceLevel;
};

export type ReplayBudgetReport = {
  config: Required<EvidenceConfig>;
  clustersEligible: number;
  clustersReplayed: number;
  replaysRun: number;
  /** Clusters not replayed, with the reason (below E1, no recipe, budget). */
  skipped: {clusterKey: string; family: string; reason: string}[];
};

/**
 * Promote E1 findings to E2 by clean-room replay, cluster by cluster, inside the budget. Mutates and returns the
 * findings (the representative of each replayed cluster gains a `clean-room-replay` evidence record).
 */
export async function promoteByReplay(findings: LadderFinding[], o: ReplayOptions & {cleanRoom: CleanRoom; config?: EvidenceConfig}):
  Promise<{findings: LadderFinding[]; clusters: ClusterReplay[]; budget: ReplayBudgetReport}> {
  const config = resolveEvidenceConfig(o.config);
  const groups = new Map<string, LadderFinding[]>();
  for (const f of findings) groups.set(f.clusterKey, [...(groups.get(f.clusterKey) ?? []), f]);
  const skipped: ReplayBudgetReport['skipped'] = [];
  const eligible: {key: string; rep: LadderFinding}[] = [];
  for (const [key, members] of groups) {
    const ready = members.filter((m) => levelIndex(m.level) >= 1 && m.recipe !== null && !m.replay);
    if (!ready.length) {
      const why = members.every((m) => levelIndex(m.level) < 1) ? 'below E1 (one signal only: no screenshot or log)'
        : members.some((m) => m.replay) ? 'already replayed' : members.map((m) => m.recipeNote).find(Boolean) ?? 'no recorded recipe';
      skipped.push({clusterKey: key, family: members[0].family, reason: why});
      continue;
    }
    const rep = [...ready].sort((a, b) => a.recipe!.length - b.recipe!.length || a.firstStep - b.firstStep || (a.id < b.id ? -1 : 1))[0];
    eligible.push({key, rep});
  }
  eligible.sort((a, b) => SEVERITY_WEIGHT[b.rep.severity] - SEVERITY_WEIGHT[a.rep.severity] || levelIndex(b.rep.level) - levelIndex(a.rep.level)
    || a.rep.firstStep - b.rep.firstStep || (a.key < b.key ? -1 : 1));
  const clusters: ClusterReplay[] = [];
  let replaysRun = 0;
  const startedAt = Date.now();
  for (const [n, {key, rep}] of eligible.entries()) {
    if (n >= config.maxClusters) { skipped.push({clusterKey: key, family: rep.family, reason: `replay budget: maxClusters ${config.maxClusters}`}); continue; }
    if (config.maxReplayMs > 0 && Date.now() - startedAt >= config.maxReplayMs) {
      skipped.push({clusterKey: key, family: rep.family, reason: `replay budget: maxReplayMs ${config.maxReplayMs}`});
      continue;
    }
    const attempts: ReplayAttempt[] = [];
    for (let i = 0; i < config.replaysPerCluster; i++) {
      o.signal?.throwIfAborted();
      const driver = await o.cleanRoom.restore(i, o.signal);
      let a: ReplayAttempt;
      try {
        a = await replayOnce(driver, rep, o, i);
      } catch (e) {
        if (o.signal?.aborted) throw e;
        a = {attempt: i, reproduced: false, failedAt: null, reason: `replay error: ${String((e as Error)?.message ?? e).slice(0, 160)}`, steps: 0, modelCalls: 0};
      } finally {
        await o.cleanRoom.release?.(driver);
      }
      replaysRun++;
      attempts.push(a);
      if (!a.reproduced) break; // 3 of 3 can no longer happen: save the budget
    }
    const reproduced = attempts.filter((a) => a.reproduced).length;
    const levelBefore = rep.level;
    rep.replay = {runs: attempts.length, reproduced, modelCalls: 0, attempts, cleanRoom: o.cleanRoom.name};
    rep.evidence.push({kind: 'clean-room-replay', runs: attempts.length, reproduced, modelCalls: 0, ref: `replay:${key}`, deviceId: rep.deviceId});
    relevel(rep);
    clusters.push({clusterKey: key, representativeId: rep.id, family: rep.family, route: rep.route, severity: rep.severity, recipeSteps: rep.recipe!.length,
      runs: attempts.length, reproduced, attempts, levelBefore, levelAfter: rep.level});
  }
  return {findings, clusters, budget: {config, clustersEligible: eligible.length, clustersReplayed: clusters.length, replaysRun, skipped}};
}

// ---------------------------------------------------------------------------------------------------------------
// Cards (B4): one per cluster at E2+, with the 3-of-3 replay flag.
// ---------------------------------------------------------------------------------------------------------------

/** Write each replayed representative's recipe (secrets redacted) as a quarantined replay file; returns the refs. */
export function writeReplayFiles(findings: LadderFinding[], dir: string): string[] {
  const refs: string[] = [];
  for (const f of findings) {
    if (!f.replay || !f.recipe) continue;
    const name = `replay-${f.clusterKey.replace(/[^a-z0-9]/gi, '_')}.json`;
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, name), JSON.stringify({quarantined: true, signature: f.signature, family: f.family, route: f.route, recipe: f.recipe,
      replay: f.replay}, null, 2) + '\n');
    f.replayRef = name;
    refs.push(name);
  }
  return refs;
}

export function toRankedIncident(f: LadderFinding): RankedIncident {
  return {
    id: f.id, title: f.message, family: f.family, route: f.route, message: f.message, severity: f.severity, clusterId: f.clusterKey, evidenceLevel: f.level,
    deviceId: f.deviceId, steps: f.recipe ? recipeToHumanSteps(f.recipe) : undefined, filmstrip: f.screenshotRefs.length ? [...f.screenshotRefs] : undefined,
    replayRef: f.replayRef ?? (f.replay && f.recipe ? `recipe:${f.clusterKey}` : undefined),
    ...(f.replay ? {replay: {runs: f.replay.runs, reproduced: f.replay.reproduced}} : {}),
  };
}

/** One card per cluster at E2+ (`boardPartition`), plus the searchable rest. */
export function findingCards(findings: readonly LadderFinding[]): {cards: BoardCard[]; searchable: RankedIncident[]} {
  return boardPartition(findings.map(toRankedIncident));
}

/** Level histogram E0…E5 (every level present, zero when empty). */
export function levelHistogram(findings: readonly {level: EvidenceLevel}[]): Record<EvidenceLevel, number> {
  const h: Record<EvidenceLevel, number> = {E0: 0, E1: 0, E2: 0, E3: 0, E4: 0, E5: 0};
  for (const f of findings) h[f.level]++;
  return h;
}

/** Secret resolver for a synthetic account (field label decides password vs identifier). */
export function credsSecretResolver(creds: {email?: string; password?: string; phone?: string}): (field: string) => string | undefined {
  return (field) => (/pass/i.test(field) ? creds.password : /phone|mobile/i.test(field) ? creds.phone ?? creds.email : creds.email ?? creds.phone);
}

/** Compact, secret-free view of a finding for reports and the frozen matcher (`level` is what it reads). */
export function findingSummary(f: LadderFinding) {
  return {
    signature: f.signature, family: f.family, route: f.route, title: f.message, severity: f.severity, origin: f.origin, level: f.level, evidenceLevel: f.level,
    clusterKey: f.clusterKey, sightings: f.sightings, recipeSteps: f.recipe?.length ?? null, ...(f.recipeNote ? {recipeNote: f.recipeNote} : {}),
    screenshots: f.screenshotRefs.length, logs: f.logRefs.length,
    ...(f.replay ? {replay: {runs: f.replay.runs, reproduced: f.replay.reproduced, modelCalls: 0, cleanRoom: f.replay.cleanRoom}} : {}),
    ...(f.replayRef ? {replayRef: f.replayRef} : {}),
  };
}

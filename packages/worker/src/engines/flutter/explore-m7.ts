import {z} from 'zod';
import {estimateTokens, selectSkillsForRoute, type MobileExplorePersona} from '../../../../contracts/src/index.ts';
import {applyAvdDisplay, displayVariant, reconcileAvdDisplay, resolveDisplayOverride, restoreAvdDisplay, verifyTaAvd, type AppliedDisplay} from '../../android/avd-display.ts';
import type {DeviceBroker} from '../../android/broker.ts';
import {compactCandidates} from '../../shared/compact.ts';
import {SYSTEM_ONE_PLACEMENTS, SystemOne, buildPickDecision, parsePick, type SystemOneConfig} from '../../shared/system-one.ts';
import {loadTargetKnowledge, projectKnowledgeRefs, type KnowledgeSnapshot} from '../../shared/target-knowledge.ts';
import {untrustedLabel} from '../../shared/untrusted.ts';
import type {AiPlanOutcome} from './explore-ai.ts';
import type {ExploreAction, ExploreStepRecord} from './explore-graph.ts';

/**
 * M7 hooks for `mobile-explore`, kept out of explore.ts / explore-ai.ts so the M6 and M7 edits there stay a few lines.
 *  - SkillTree: route-matched target skills (trusted, human-authored, hygiene-audited) for the AI planner.
 *  - Candidate compaction before the planner sees the screen (validation still uses the full action set).
 *  - System One single-step pick for `stall-recovery`/`new-route` triggers (shadow by default; act skips the chat call).
 *  - Measurement: prompt chars/tokens per AI call, unusable plans, decision-point corpus for Harness² offline probing.
 */
/** `m7Context: false` is a measurement-only A/B switch: the pre-M7 planner context (no compaction, no skills, no System One). */
export type M7ExploreInput = {systemOne?: SystemOneConfig; recordDecisionPoints?: boolean; m7Context?: boolean; includeSkills?: boolean};
export const S1_PICK_TRIGGERS = new Set(['stall-recovery', 'new-route']);

export type DecisionPoint = {
  step: number;
  trigger: string;
  route: string;
  stateHash: string;
  persona: string;
  candidates: {id: string; kind: string; label: string; tried: boolean}[];
  hiddenByCompaction: {offscreen: number; knownInert: number; duplicates: number};
  chosen?: {source: 'ai' | 'system-one' | 'rule'; actionId?: string; kind: string};
  /** Candidates on screen before compaction. */
  full?: number;
  outcome?: {changed: boolean; newState: boolean; newRoute: boolean; toRoute: string; apiRequestsDelta?: number};
};

export class M7Explore {
  readonly knowledge: KnowledgeSnapshot;
  readonly s1: SystemOne;
  readonly stats = {
    aiCalls: 0, promptChars: [] as number[], skillsChars: 0, skillsLoaded: new Set<string>(),
    compaction: {calls: 0, original: 0, kept: 0, offscreen: 0, knownInert: 0, duplicates: 0},
    aiUnusablePlans: 0, s1Picks: 0, s1Shadow: 0,
  };
  readonly decisionPoints: DecisionPoint[] = [];
  private pending?: DecisionPoint;
  private lastCompaction = {offscreen: 0, knownInert: 0, duplicates: 0};

  constructor(job: any, private readonly input: M7ExploreInput, opts: {memoryFile?: string; persona?: string} = {}) {
    const refs = projectKnowledgeRefs(job.project);
    this.knowledge = loadTargetKnowledge({memoryFile: refs.memoryFile ?? opts.memoryFile, skillsDir: refs.skillsDir});
    this.s1 = new SystemOne(job, input.m7Context === false ? {mode: 'off'} : input.systemOne ?? {mode: 'shadow', placements: {'explore-pick': 'shadow'}});
    this.persona = opts.persona ?? 'default';
  }
  private readonly persona: string;

  /**
   * Trusted skills text for the planner's system prompt (≤ 700 chars, no index).
   * M7 A/B showed skills add +13.9% prompt overhead on routine steps with no coverage gain, so by default
   * skills load only on `stall-recovery` (or when `includeSkills: true` is explicitly passed).
   */
  skills(route: string, trigger?: string): string | undefined {
    if (this.input.m7Context === false) return undefined;
    if (!this.input.includeSkills && trigger && trigger !== 'stall-recovery') return undefined;
    const sel = selectSkillsForRoute(this.knowledge.skills, {surface: 'mobile-explore', route, budgetChars: 700, withIndex: false});
    sel.loaded.forEach(n => this.stats.skillsLoaded.add(n));
    this.stats.skillsChars += sel.chars;
    return sel.text || undefined;
  }

  /** Actions the planner sees. Text fields are always kept; chosen ids are a subset of the full set by construction. */
  compact(actions: ExploreAction[], stateId: string, trace: ExploreStepRecord[], screenHeight?: number, screenWidth?: number): ExploreAction[] {
    if (this.input.m7Context === false) {
      this.lastCompaction = {offscreen: 0, knownInert: 0, duplicates: 0};
      return actions;
    }
    const c = compactCandidates(actions, {stateId, trace: trace as any, screenHeight, screenWidth});
    this.lastCompaction = {offscreen: c.offscreen, knownInert: c.knownInert, duplicates: c.duplicates};
    const s = this.stats.compaction;
    s.calls++;
    s.original += c.original;
    s.kept += c.kept.length;
    s.offscreen += c.offscreen;
    s.knownInert += c.knownInert;
    s.duplicates += c.duplicates;
    // Never hand the planner an empty screen because of compaction: fall back to the full list.
    return c.kept.length ? c.kept : actions;
  }

  /** Account one planner call (the prompt is rebuilt deterministically by the caller for measurement). */
  notePrompt(system: string, user: string) {
    this.stats.aiCalls++;
    this.stats.promptChars.push(system.length + user.length);
  }

  /**
   * System One pick for stall/new-route single-step decisions. Returns an action id to execute only in `act` mode with a
   * confident answer; in shadow mode it records the pick for agreement stats and returns undefined.
   */
  async pick(opts: {step: number; trigger: string; route: string; stateId: string; goals: string[]; actions: ExploreAction[]; tried: Set<string>; formEntry: boolean; signal?: AbortSignal}) {
    if (!S1_PICK_TRIGGERS.has(opts.trigger) || opts.formEntry) return undefined;
    const d = buildPickDecision({route: opts.route, trigger: opts.trigger, persona: this.persona, goals: opts.goals,
      candidates: opts.actions.map(a => ({id: a.id, kind: a.kind, label: a.label, tried: opts.tried.has(a.controlKey)}))});
    if (!d.questions) return undefined;
    const res = await this.s1.ask('explore-pick', d.state, d.questions, opts.signal);
    if (!res) return undefined;
    const picked = parsePick(res.answers, d.keyToId);
    if (res.record.mode === 'act' && picked) {
      res.record.acted = true;
      this.stats.s1Picks++;
      return picked.id;
    }
    this.stats.s1Shadow++;
    (res.record as any).shadowPick = picked?.id;
    return undefined;
  }

  /** Shadow agreement: compare the planner's actual first pick with the last shadow System One pick on this state. */
  notePlannerPick(actionId: string | undefined) {
    const last = [...this.s1.records].reverse().find(r => r.placement === 'explore-pick' && r.ok && !r.acted && r.agreed === undefined);
    const shadow = last && (last as any).shadowPick;
    if (last && shadow && actionId) {
      last.baseline = actionId;
      last.agreed = shadow === actionId;
    }
  }

  /** Start a decision-point record before the step executes (corpus for offline Harness² probes). */
  beginDecision(p: Omit<DecisionPoint, 'candidates' | 'hiddenByCompaction' | 'persona' | 'outcome'> & {actions: ExploreAction[]; full: number; tried: Set<string>}) {
    if (this.input.recordDecisionPoints === false) return;
    this.pending = {
      step: p.step, trigger: p.trigger, route: untrustedLabel(p.route, 120), stateHash: p.stateHash, persona: this.persona, chosen: p.chosen, full: p.full,
      candidates: p.actions.slice(0, 35).map(a => ({id: a.id, kind: a.kind, label: untrustedLabel(a.label, 60), tried: p.tried.has(a.controlKey)})),
      hiddenByCompaction: {...this.lastCompaction},
    };
  }

  /** Close the pending decision point with the observed outcome of the executed step. */
  endDecision(rec: ExploreStepRecord | undefined, seen: {newState: boolean; newRoute: boolean}) {
    if (!this.pending) return;
    if (rec) this.pending.outcome = {changed: rec.changed, newState: seen.newState, newRoute: seen.newRoute, toRoute: untrustedLabel(rec.toRoute, 120), apiRequestsDelta: rec.apiRequestsDelta};
    if (this.decisionPoints.length < 120) this.decisionPoints.push(this.pending);
    this.pending = undefined;
  }

  /** `plannerPromptChars` = system+user chars per planner call, measured inside MobileAiPlanner.choose(). */
  details(plannerPromptChars: number[] = this.stats.promptChars) {
    const p = plannerPromptChars;
    const c = this.stats.compaction;
    return {
      knowledge: {skillsLoaded: [...this.stats.skillsLoaded], rejected: this.knowledge.rejected},
      promptBudget: {aiCalls: p.length, meanPromptChars: p.length ? Math.round(p.reduce((a, b) => a + b, 0) / p.length) : null,
        meanPromptEstTokens: p.length ? Math.round(p.reduce((a, b) => a + b, 0) / p.length / 4) : null, totalPromptChars: p.reduce((a, b) => a + b, 0)},
      compaction: {...c, keptPct: c.original ? Number(((c.kept / c.original) * 100).toFixed(1)) : null},
      aiUnusablePlans: this.stats.aiUnusablePlans,
      systemOne: {...this.s1.summary(), picksActed: this.stats.s1Picks, shadowPicks: this.stats.s1Shadow},
      decisionPoints: this.decisionPoints.length,
      m7Context: this.input.m7Context !== false,
    };
  }

  decisionPointsJsonl() {
    return this.decisionPoints.map(d => JSON.stringify(d)).join('\n') + (this.decisionPoints.length ? '\n' : '');
  }
}

/**
 * False passes, measured instead of asserted: a `passed` exploration assertion whose location an independent oracle
 * marked `failed` in the same run. `null` when no oracle produced a conclusive outcome (not measurable).
 */
export function computeFalsePasses(stepAssertions: {status: string; probe?: {location?: string}}[], oracleAssertions: {status: string; probe?: {location?: string}}[], conclusiveOracleOutcomes: number): number | null {
  if (!conclusiveOracleOutcomes) return null;
  const failed = new Set(oracleAssertions.filter(a => a.status === 'failed' && a.probe?.location).map(a => a.probe!.location!));
  return stepAssertions.filter(a => a.status === 'passed' && a.probe?.location && failed.has(a.probe.location)).length;
}

export const estPromptTokens = (system: string, user: string) => estimateTokens(system) + estimateTokens(user);

const m7InputSchema = z.object({
  systemOne: z.object({
    mode: z.enum(['off', 'shadow', 'act']).optional(),
    placements: z.record(z.enum(SYSTEM_ONE_PLACEMENTS), z.enum(['off', 'shadow', 'act'])).optional(),
    model: z.string().regex(/^explabs\/[a-z0-9.-]{1,60}$/).optional(),
  }).optional(),
  recordDecisionPoints: z.boolean().optional(),
  m7Context: z.boolean().optional(),
  includeSkills: z.boolean().optional(),
  guidanceOverride: z.string().max(900).optional(),
});

/** M7 inputs read from the raw job input (kept out of the shared contract so M6/M7 contract edits never collide). */
export function parseM7Input(raw: unknown): M7ExploreInput & {guidanceOverride?: string} {
  const r = m7InputSchema.safeParse(raw ?? {});
  return r.success ? r.data : {};
}

/** A confident System One pick expressed as a planner outcome, so explore.ts handles it like any single-step AI plan. */
export function systemOnePlan(target: ExploreAction): AiPlanOutcome {
  const action = {kind: 'tap' as const, actionId: target.id, label: target.label, center: target.center, selector: target.selector};
  return {action, actions: [{action, reason: 'System One pick'}], reason: 'System One pick (0 output tokens)', servedBy: 'explabs/clef', latencyMs: 0};
}

export type M7Display =
  | {status: 'none'}
  | {status: 'skipped-physical-device' | 'skipped-not-ta-avd'; reason: string; requested: string}
  | {status: 'failed'; error: string; requested: string}
  | (AppliedDisplay & {requested: string; restored?: unknown; restoreError?: string});

/** Apply the persona display override on a verified ta-* AVD; physical phones and foreign emulators are skipped. */
export async function m7ApplyDisplay(broker: DeviceBroker, jobId: string, rawInput: unknown, persona: MobileExplorePersona): Promise<M7Display> {
  const raw = (rawInput ?? {}) as Record<string, unknown>;
  // Avoid stacking OS-level persona display overrides (e.g. 2.0x) underneath M6's in-app `adaptabilityPass` unless explicitly requested.
  const effectiveDisplayInput = raw.adaptabilityPass === true && (raw.displayOverride === undefined || raw.displayOverride === 'persona')
    ? 'off'
    : raw.displayOverride;
  const override = resolveDisplayOverride(effectiveDisplayInput, persona);
  const isEmu = /^emulator-\d+$/.test(broker.serial);
  let avd: string | undefined;
  if (isEmu) {
    try {
      avd = await verifyTaAvd(broker);
      await reconcileAvdDisplay(broker, avd); // crash recovery from an earlier run, even when no override is requested
    } catch (e: any) {
      if (!override) return {status: 'none'};
      return {status: 'skipped-not-ta-avd', reason: String(e?.message ?? e).slice(0, 200), requested: displayVariant(override)};
    }
  }
  if (!override) return {status: 'none'};
  if (!isEmu || !avd) return {status: 'skipped-physical-device', reason: 'Display overrides are AVD-only; the persona runs unchanged on physical phones', requested: displayVariant(override)};
  try {
    return {...(await applyAvdDisplay(broker, avd, override, jobId)), requested: displayVariant(override)};
  } catch (e: any) {
    return {status: 'failed', error: String(e?.message ?? e).slice(0, 200), requested: displayVariant(override)};
  }
}

export async function m7RestoreDisplay(broker: DeviceBroker, d: M7Display): Promise<M7Display> {
  if (d.status !== 'applied' || 'restored' in d) return d;
  try {
    const restored = await restoreAvdDisplay(broker, d.avd);
    return {...d, restored: restored ?? null};
  } catch (e: any) {
    // The marker stays; the next run on this AVD restores it before doing anything else.
    return {...d, restoreError: String(e?.message ?? e).slice(0, 200)};
  }
}

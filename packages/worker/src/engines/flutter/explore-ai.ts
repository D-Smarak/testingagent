import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {auditKnowledgeText, isSubscriptionModel, type MobileExplorePersona} from '../../../../contracts/src/index.ts';
import {jobModelAccess, subscriptionAdmitted, subscriptionStructured, type CliSchema} from '../../repair/codex-review.ts';
import {subscriptionAllowedForClass} from '../../../../contracts/src/models.ts';
import {runNodeChild} from '../../runners/process-runner.ts';
import {chat, modelSession, toolArgs, type ModelSession} from '../../shared/model.ts';
import {redactSecretValues, redactText} from '../../shared/redact.ts';
import {UNTRUSTED_RULE, untrustedLabel, untrustedSnippet} from '../../shared/untrusted.ts';
import type {ExploreAction, ExploreStepAction, ExploreStepRecord, ScreenGraph} from './explore-graph.ts';
import {captureTargetMemorySnapshot, sliceTargetMemory} from './memory-reflect.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const IMAGING_CHILD = path.resolve(here, '../ux-review/imaging-child.ts');

/** Decide when Set-of-Mark visual screenshot annotation should be attached to help the AI planner. */
export function shouldUseSetOfMark(trigger: string, actions: ExploreAction[]): boolean {
  if (trigger === 'stall-recovery') return true;
  const unlabeled = actions.filter(a => !a.label || /^\[?unlabeled/i.test(a.label) || a.label.trim().length <= 1);
  return unlabeled.length >= 2;
}

/**
 * Overlay numbered Set-of-Mark tags (`[0]`, `[1]`, ...) matching candidate indices onto a screenshot using
 * the isolated offline `imaging-child.ts` helper, returning a PNG data URL.
 */
export async function buildSetOfMarkImage(opts: {
  screenshotPath: string;
  actions: ExploreAction[];
  screen: {width: number; height: number};
  dir: string;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  if (!fs.existsSync(opts.screenshotPath) || opts.screen.width <= 0 || opts.screen.height <= 0) return undefined;
  const boxes = opts.actions.slice(0, 24).map(a => {
    const {left: x1, top: y1, right: x2, bottom: y2} = a.box;
    const x = Math.max(0, Math.min(998, Math.round((x1 / opts.screen.width) * 1000)));
    const y = Math.max(0, Math.min(998, Math.round((y1 / opts.screen.height) * 1000)));
    const w = Math.max(4, Math.min(1000 - x, Math.round(((x2 - x1) / opts.screen.width) * 1000)));
    const h = Math.max(4, Math.min(1000 - y, Math.round(((y2 - y1) / opts.screen.height) * 1000)));
    return {x, y, w, h, label: `[${a.id}]`};
  });
  if (!boxes.length) return undefined;
  const id = crypto.randomBytes(4).toString('hex');
  const specFile = path.join(opts.dir, `som-spec-${id}.json`);
  const outFile = path.join(opts.dir, `som-${id}.png`);
  try {
    fs.writeFileSync(specFile, JSON.stringify({ops: [{op: 'annotate', in: opts.screenshotPath, out: outFile, boxes}]}));
    const r = await runNodeChild(IMAGING_CHILD, [specFile], {jobDir: opts.dir, timeoutMs: 30_000, signal: opts.signal, nodeArgs: ['--import', 'tsx']});
    const line = r.stdout.split('\n').reverse().find(l => l.startsWith('{"results"'));
    if (!line) return undefined;
    const parsed = JSON.parse(line);
    if (!parsed?.results?.[0]?.ok || !fs.existsSync(outFile)) return undefined;
    return 'data:image/png;base64,' + fs.readFileSync(outFile).toString('base64');
  } catch {
    return undefined;
  } finally {
    try { fs.unlinkSync(specFile); } catch {}
    try { fs.unlinkSync(outFile); } catch {}
  }
}

/** Persona briefs inspired by mobile-agent-testers: shift exploration priorities cleanly without duplicating engines. */
export const PERSONA_BRIEFS: Record<MobileExplorePersona, string> = {
  default: 'Balanced QA explorer: maximize unique routes/screens, exercise core business flows, fill forms sensibly, and recover from stalls.',
  'first-time-user': 'Unfamiliar first-time user: skip onboarding hints, explore empty states, tap Back mid-flow, and flag confusing labels, dead ends, or silent errors that a newcomer cannot recover from.',
  'unicode-a11y': 'Accessibility & international-input user: test non-ASCII / Unicode numerals and text in form fields, inspect unlabeled or tiny buttons, and verify readable error states.',
  'impatient-buyer': 'Impatient shopper: double-tap primary submit/checkout/cart buttons, tap Back mid-load, re-open detail screens, and stress state transitions for duplicate requests or crashes.',
  'edge-input': 'Boundary tester: enter empty, whitespace, extreme-length, zero/negative, and special-character inputs into forms and search boxes to uncover 500s or unhandled validation crashes.',
};

/**
 * Selectively load only the sections of a target's Markdown memory file (`targets/<app>/MEMORY.md`)
 * relevant to the current route (SkillTree / Hermes pattern), bounded and strictly confined inside `targets/`.
 */
export function loadRelevantTargetMemory(memoryFile: string | undefined, route: string, maxChars = 1200): string | undefined {
  return sliceTargetMemory(captureTargetMemorySnapshot(memoryFile), route, maxChars);
}

export type AiDecisionSuggestion = {
  title: string;
  summary: string;
  brdNote: string;
};

export type AiPlannedStep = {
  action: ExploreStepAction;
  reason?: string;
};

export type AiPlanOutcome = {
  action?: ExploreStepAction;
  actions?: AiPlannedStep[];
  reason?: string;
  ambiguity?: AiDecisionSuggestion;
  servedBy?: string;
  provider?: 'subscription' | 'gateway';
  tokens?: number;
  latencyMs: number;
  error?: string;
};

export type AiExploreStats = {
  requestedModel: string;
  servedModels: string[];
  calls: number;
  succeeded: number;
  failed: number;
  fallbackChoices: number;
  /** M7: model-returned actionIds that were not on the candidate list (measured, not inferred from reason text). */
  invalidActionIds?: number;
  /** M7: system + user prompt characters per planner call (context-budget evidence). */
  promptChars?: number[];
  tokens: number;
  totalLatencyMs: number;
  estimatedUsd: number;
  errors: string[];
};

export const MOBILE_EXPLORE_AI_SCHEMA: CliSchema = {
  type: 'object',
  properties: {
    kind: {type: 'string', enum: ['tap', 'double-tap', 'long-press', 'type', 'scroll-down', 'scroll-up', 'swipe-left', 'swipe-right', 'pull-to-refresh', 'ime-submit', 'back', 'hide-keyboard', 'open-link']},
    actionId: {type: 'string'},
    inputText: {type: 'string'},
    linkUrl: {type: 'string'},
    reason: {type: 'string'},
    ambiguityTitle: {type: 'string'},
    ambiguitySummary: {type: 'string'},
    ambiguityBrdNote: {type: 'string'},
  },
  required: ['kind', 'actionId', 'inputText', 'linkUrl', 'reason', 'ambiguityTitle', 'ambiguitySummary', 'ambiguityBrdNote'],
  additionalProperties: false,
};

export const MOBILE_EXPLORE_AI_MULTISTEP_SCHEMA: CliSchema = {
  type: 'object',
  properties: {
    steps: {
      type: 'array',
      minItems: 1,
      maxItems: 3,
      items: {
        type: 'object',
        properties: {
          kind: {type: 'string', enum: ['tap', 'double-tap', 'long-press', 'type', 'scroll-down', 'scroll-up', 'swipe-left', 'swipe-right', 'pull-to-refresh', 'ime-submit', 'back', 'hide-keyboard', 'open-link']},
          actionId: {type: 'string'},
          inputText: {type: 'string'},
          linkUrl: {type: 'string'},
          reason: {type: 'string'},
        },
        required: ['kind', 'actionId', 'inputText', 'linkUrl', 'reason'],
        additionalProperties: false,
      },
    },
    ambiguityTitle: {type: 'string'},
    ambiguitySummary: {type: 'string'},
    ambiguityBrdNote: {type: 'string'},
  },
  required: ['steps', 'ambiguityTitle', 'ambiguitySummary', 'ambiguityBrdNote'],
  additionalProperties: false,
};

/** LLMDroid-style hybrid gate: invoke AI on new routes with branching/forms, or when coverage stalls. */
export function shouldConsultAi(opts: {
  calls: number;
  maxModelCalls: number;
  isNewRoute: boolean;
  aiEveryNewRoute: boolean;
  stepsSinceNewState: number;
  aiStallThreshold: number;
  actions: ExploreAction[];
  step: number;
}): {consult: boolean; trigger: string} {
  if (opts.calls >= opts.maxModelCalls) return {consult: false, trigger: 'cap-reached'};
  if (opts.step === 0 && opts.actions.length >= 1) return {consult: true, trigger: 'initial-plan'};
  if (opts.stepsSinceNewState >= opts.aiStallThreshold) return {consult: true, trigger: 'stall-recovery'};
  if (opts.isNewRoute && opts.aiEveryNewRoute && opts.actions.length >= 2) return {consult: true, trigger: 'new-route'};
  const hasUnfilledText = opts.actions.some(a => a.kind === 'textField' && !a.value && !a.obscured);
  if (hasUnfilledText && opts.stepsSinceNewState >= 1) return {consult: true, trigger: 'form-entry'};
  return {consult: false, trigger: 'rule-fast-path'};
}

/**
 * Substitute symbolic credential placeholders locally; real secret values never enter prompts.
 * Any OpenBao-sourced credential marks `isSecret: true` so it never leaks into traces, Decision Cards, or exported tests.
 * `allowPassword` must be `true` (obscured password field or declarative authSteps) before substituting `{{password}}`.
 */
export type ExploreCreds = {email?: string; password?: string; phone?: string; secrets?: Map<string, {name: string; kind: string; value: string}>};

export function resolvePlaceholders(
  raw: string,
  creds: ExploreCreds,
  opts: {allowPassword?: boolean} = {},
): {text: string; isSecret: boolean; blockedPassword?: boolean} {
  let text = raw;
  let isSecret = false;
  // `{{secret:NAME}}`: dashboard-attached session/project secrets. Password-kind secrets follow the {{password}} rule
  // (obscured fields only); an unknown name resolves to nothing so the caller refuses the step.
  if (/\{\{secret:/.test(text)) {
    let blocked = false, unknown = false;
    text = text.replace(/\{\{secret:([A-Za-z0-9 _.-]{1,60})\}\}/g, (_m, name: string) => {
      const entry = creds.secrets?.get(name.toLowerCase());
      if (!entry) return (unknown = true), '';
      if (entry.kind === 'password' && opts.allowPassword === false) return (blocked = true), '';
      return entry.value;
    });
    isSecret = true;
    if (blocked) return {text: '', isSecret: true, blockedPassword: true};
    if (unknown) return {text: '', isSecret: true};
  }
  if (text.includes('{{password}}')) {
    if (opts.allowPassword === false) return {text: '', isSecret: true, blockedPassword: true};
    if (creds.password) {
      text = text.replaceAll('{{password}}', creds.password);
      isSecret = true;
    }
  }
  if (text.includes('{{email}}') && creds.email) {
    text = text.replaceAll('{{email}}', creds.email);
    isSecret = true;
  }
  if (text.includes('{{phone}}') && creds.phone) {
    text = text.replaceAll('{{phone}}', creds.phone);
    isSecret = true;
  }
  return {text: text.slice(0, 250), isSecret};
}

/** M7: tap/double-tap/type steps whose `actionId` is not on the candidate list (single-step or multi-step answers). */
export function countInvalidActionIds(raw: unknown, actions: {id: string}[]): number {
  if (!raw || typeof raw !== 'object') return 0;
  const r = raw as Record<string, unknown>;
  const steps = Array.isArray(r.steps) ? r.steps : [r];
  const ids = new Set(actions.map(a => a.id));
  return steps.filter((st: any) => st && ['tap', 'double-tap', 'long-press', 'type'].includes(String(st.kind)) && !ids.has(String(st.actionId ?? '').trim())).length;
}

/** M7 Harness² tunable block: strategy guidance only. Everything else in the system prompt is locked. */
export const EXPLORER_GUIDANCE = [
  '- Prefer UNTRIED controls (`tried: false`) that unlock new routes, tabs, search, cart/checkout, profile, settings, or messaging.',
  '- Never repeat an action that already produced `changed: false` unless filling a prerequisite form field first.',
];

/** A guidance override is used only if it is short `- ` lines that pass the knowledge audit; otherwise the default. */
export function resolveExplorerGuidance(override?: string): string[] {
  if (!override) return EXPLORER_GUIDANCE;
  const lines = override.split('\n').map(l => l.trim()).filter(Boolean);
  const ok = lines.length >= 1 && lines.length <= 6 && lines.every(l => l.startsWith('- ') && l.length <= 240) && auditKnowledgeText(override, 900).length === 0;
  return ok ? lines : EXPLORER_GUIDANCE;
}

export function buildAiExplorePrompt(opts: {
  route: string;
  stateId: string;
  imeShown: boolean;
  trigger: string;
  goals: string[];
  sampleInputs: string[];
  seedLinks: string[];
  actions: ExploreAction[];
  triedOnState: Set<string>;
  graph: ScreenGraph;
  recentTrace: ExploreStepRecord[];
  hasAccountCreds: boolean;
  /** Names and kinds of dashboard-attached secrets (never values). */
  secretNames?: {name: string; kind: string}[];
  multiStep?: boolean;
  persona?: MobileExplorePersona;
  targetMemory?: string;
  relevantBrdRules?: string[];
  /** M7 SkillTree: route-matched target playbook (trusted, human-authored, hygiene-audited). */
  targetSkills?: string;
  /** M7 Harness²: replaces only the tunable strategy lines (EXPLORER_GUIDANCE); locked rules always stay verbatim. */
  guidanceOverride?: string;
  /** M8 Feature Map: user-facing feature context matching the current route (injected into user prompt only). */
  featureContext?: string;
  /** Owner-authored team knowledge (Knowledge page): trusted, hygiene-audited at creation. */
  teamKnowledge?: string;
}) {
  const candidates = opts.actions.slice(0, 35).map(a => ({
    id: a.id,
    kind: a.kind,
    label: untrustedLabel(a.label, 80),
    hint: a.hint ? untrustedLabel(a.hint, 60) : '',
    tried: opts.triedOnState.has(a.controlKey),
    focused: a.focused,
    obscured: a.obscured,
    yBand: a.center[1],
  }));
  const recent = opts.recentTrace.slice(-6).map(r => ({
    step: r.step,
    route: untrustedLabel(r.fromRoute, 80),
    action: `${r.action.kind}${'label' in r.action ? ` "${untrustedLabel(r.action.label, 50)}"` : ''}`,
    changed: r.changed,
    landed: untrustedLabel(r.toRoute, 80),
  }));
  const personaBrief = PERSONA_BRIEFS[opts.persona ?? 'default'] ?? PERSONA_BRIEFS.default;
  const system = [
    'You are an autonomous mobile QA exploration planner guiding a Flutter Android app explorer.',
    `Persona: ${personaBrief}`,
    'Rules:',
    opts.multiStep
      ? '- Return a short `steps` mini-plan of 1 to 3 concrete actions on the current screen (e.g. fill visible fields, hide keyboard, then tap submit). Stop the plan right after any step expected to change screens.'
      : '- Pick ONLY one action from the provided candidate list (using exact `actionId`) or choose `scroll-down`, `scroll-up`, `back`, `hide-keyboard`, or `open-link` (only from declared seed links).',
    '- For tap/double-tap/type steps, use ONLY exact `actionId` values from the candidate list; never invent coordinates or hidden IDs.',
    '- Only use `kind: "type"` on controls with `kind: "textField"`. Only use `{{password}}` on `obscured: true` password fields.',
    ...resolveExplorerGuidance(opts.guidanceOverride),
    opts.hasAccountCreds
      ? '- If filling a login form, put literal `{{email}}`, `{{password}}` (obscured password field only), or `{{phone}}` in `inputText`; never invent account passwords.'
      : '- Use realistic synthetic test strings or Unicode edge inputs from the provided sample inputs when testing form fields.',
    ...(opts.secretNames?.length ? [`- Secrets available (values hidden): ${opts.secretNames.map(x => `{{secret:${x.name}}} (${x.kind})`).join(', ')}. To use one, put the literal placeholder in \`inputText\`; password-kind secrets go only into \`obscured: true\` fields.`] : []),
    '- Never claim a test passed. If you notice an ambiguous product rule or unexpected silent error/restriction with no clear rule, fill `ambiguityTitle`, `ambiguitySummary`, and `ambiguityBrdNote` in plain, non-technical English; otherwise leave those three strings empty `""`.',
    '- Leave unused string fields as `""`.',
    UNTRUSTED_RULE,
    ...(opts.targetSkills ? ['Target playbook for this screen (trusted, project-owned guidance):', opts.targetSkills] : []),
  ].join('\n');

  const safeStateHash = opts.stateId.includes('#') ? opts.stateId.slice(opts.stateId.lastIndexOf('#') + 1, opts.stateId.lastIndexOf('#') + 17) : opts.stateId.slice(0, 16);
  const user = [
    `Trigger: ${opts.trigger} | keyboardShown=${opts.imeShown} | stateHash=${safeStateHash}`,
    `Current screen:\n${untrustedSnippet(opts.route, 'app:route', 240)}`,
    ...(opts.featureContext ? [opts.featureContext] : []),
    `Exploration goals: ${opts.goals.length ? opts.goals.join(' | ') : 'Maximize unique routes and core user journeys'}`,
    ...(opts.teamKnowledge ? [`Team knowledge (owner-authored terms, rules and known behaviour; do not report known behaviour as a bug):\n${opts.teamKnowledge}`] : []),
    ...(opts.relevantBrdRules?.length ? [`Screen-relevant BRD rules:\n${opts.relevantBrdRules.slice(0, 5).map(r => `- ${r}`).join('\n')}`] : []),
    ...(opts.targetMemory ? [`Target memory (lessons from prior runs):\n${untrustedSnippet(opts.targetMemory, 'target:memory', 1200)}`] : []),
    `Visited routes (${opts.graph.routes.size}): ${untrustedSnippet([...opts.graph.routes].slice(-20).join(', '), 'app:routes', 1200)}`,
    `Sample fixture inputs: ${opts.sampleInputs.length ? opts.sampleInputs.join(', ') : '(none)'}`,
    `Allowed seed links: ${opts.seedLinks.length ? opts.seedLinks.join(', ') : '(none)'}`,
    `Recent steps:\n${untrustedSnippet(JSON.stringify(recent), 'app:trace', 1800)}`,
    `Candidate UI controls on screen:\n${untrustedSnippet(JSON.stringify(candidates), 'app:semantics', 5000)}`,
  ].join('\n');

  // Screen text may echo a typed secret; scrub before it can reach any model.
  return {system: redactSecretValues(system), user: redactSecretValues(user)};
}

function parseAmbiguity(raw: Record<string, unknown>): AiDecisionSuggestion | undefined {
  const ambTitle = String(raw.ambiguityTitle ?? '').trim();
  const ambSummary = String(raw.ambiguitySummary ?? '').trim();
  const ambBrd = String(raw.ambiguityBrdNote ?? '').trim();
  return ambTitle.length >= 6 && ambSummary.length >= 10
    ? {title: ambTitle.slice(0, 180), summary: ambSummary.slice(0, 600), brdNote: (ambBrd || 'Silent in locked rules').slice(0, 220)}
    : undefined;
}

function parseSingleStep(
  raw: Record<string, unknown>,
  actions: ExploreAction[],
  seedLinks: string[],
  creds: ExploreCreds,
): {action?: ExploreStepAction; reason?: string} {
  const kind = String(raw.kind ?? '');
  const actionId = String(raw.actionId ?? '').trim();
  const inputText = String(raw.inputText ?? '').trim();
  const linkUrl = String(raw.linkUrl ?? '').trim();
  const reason = String(raw.reason ?? '').trim().slice(0, 240);

  if (kind === 'scroll-down' || kind === 'scroll-up') {
    return {action: {kind: 'scroll', direction: kind === 'scroll-up' ? 'UP' : 'DOWN'}, reason};
  }
  if (kind === 'swipe-left' || kind === 'swipe-right') {
    return {action: {kind: 'swipe', direction: kind === 'swipe-left' ? 'LEFT' : 'RIGHT'}, reason};
  }
  if (kind === 'pull-to-refresh') return {action: {kind: 'pull-to-refresh'}, reason};
  if (kind === 'ime-submit') return {action: {kind: 'ime-submit', key: 'ENTER'}, reason};
  if (kind === 'back') return {action: {kind: 'back', count: 1}, reason};
  if (kind === 'hide-keyboard') return {action: {kind: 'hide-keyboard'}, reason};
  if (kind === 'open-link' && seedLinks.includes(linkUrl)) {
    return {action: {kind: 'open-link', url: linkUrl}, reason};
  }

  const target = actions.find(a => a.id === actionId);
  if (!target) return {reason: reason || 'AI picked an invalid or absent actionId'};

  if (kind === 'type') {
    if (target.kind !== 'textField') {
      return {reason: 'Refused type action on non-textField control'};
    }
    const resolved = resolvePlaceholders(inputText || 'TA-Check', creds, {allowPassword: target.obscured === true});
    if (resolved.blockedPassword) {
      return {reason: 'Refused {{password}} substitution into non-obscured control'};
    }
    if (!resolved.text) return {reason: 'Empty resolved inputText'};
    return {
      action: {kind: 'type', actionId: target.id, label: target.label, center: target.center, text: resolved.text, isSecret: resolved.isSecret, selector: target.selector},
      reason,
    };
  }
  if (kind === 'double-tap') {
    return {action: {kind: 'double-tap', actionId: target.id, label: target.label, center: target.center, selector: target.selector}, reason};
  }
  if (kind === 'long-press') {
    return {action: {kind: 'long-press', actionId: target.id, label: target.label, center: target.center, selector: target.selector}, reason};
  }
  if (kind === 'tap') {
    return {action: {kind: 'tap', actionId: target.id, label: target.label, center: target.center, selector: target.selector}, reason};
  }
  return {reason: 'Unsupported AI action kind'};
}

/** Validate and translate a structured AI response (single step or 1-3 step mini-plan) into safe actions. */
export function parseAiMultiStepChoice(
  raw: Record<string, unknown>,
  actions: ExploreAction[],
  seedLinks: string[],
  creds: ExploreCreds,
): {action?: ExploreStepAction; actions: AiPlannedStep[]; reason?: string; ambiguity?: AiDecisionSuggestion} {
  const ambiguity = parseAmbiguity(raw);
  if (Array.isArray(raw.steps)) {
    const planned: AiPlannedStep[] = [];
    let firstReason: string | undefined;
    for (const item of raw.steps.slice(0, 3)) {
      if (!item || typeof item !== 'object') continue;
      const step = parseSingleStep(item as Record<string, unknown>, actions, seedLinks, creds);
      if (!firstReason && step.reason) firstReason = step.reason;
      if (step.action) planned.push({action: step.action, reason: step.reason});
      else break; // Stop queuing if any step references an invalid/unknown control.
    }
    return {
      action: planned[0]?.action,
      actions: planned,
      reason: planned[0]?.reason ?? firstReason ?? 'AI multi-step plan had no valid actions',
      ambiguity,
    };
  }
  const single = parseSingleStep(raw, actions, seedLinks, creds);
  return {
    action: single.action,
    actions: single.action ? [{action: single.action, reason: single.reason}] : [],
    reason: single.reason,
    ambiguity,
  };
}

/** Validate and translate a structured single-step AI response into a safe concrete `ExploreStepAction`. */
export function parseAiChoice(
  raw: Record<string, unknown>,
  actions: ExploreAction[],
  seedLinks: string[],
  creds: ExploreCreds,
): {action?: ExploreStepAction; reason?: string; ambiguity?: AiDecisionSuggestion} {
  const res = parseAiMultiStepChoice(raw, actions, seedLinks, creds);
  return {action: res.action, reason: res.reason, ambiguity: res.ambiguity};
}

/**
 * Stateful AI planner that tries the configured subscription CLI (`codex:gpt-6-luna` / admitted `claude:*`)
 * inside bubblewrap first, and falls back to the coordinator's free-only model gateway (`tier:standard`)
 * if configured or if the subscription CLI is unavailable.
 */
export class MobileAiPlanner {
  private gatewaySession?: ModelSession;
  private gatewayRetryAfter = 0;
  readonly stats: AiExploreStats;

  constructor(
    private readonly job: any,
    private readonly model: string,
    private readonly signal?: AbortSignal,
  ) {
    this.stats = {
      requestedModel: model,
      servedModels: [],
      calls: 0,
      succeeded: 0,
      failed: 0,
      fallbackChoices: 0,
      tokens: 0,
      totalLatencyMs: 0,
      estimatedUsd: 0,
      errors: [],
    };
  }

  private async ensureGateway(): Promise<ModelSession | undefined> {
    if (this.gatewaySession) return this.gatewaySession;
    if (Date.now() < this.gatewayRetryAfter) return undefined;
    try {
      this.gatewaySession = await modelSession(this.job);
      return this.gatewaySession;
    } catch {
      this.gatewayRetryAfter = Date.now() + 10_000;
      return undefined;
    }
  }

  async choose(opts: {
    route: string;
    stateId: string;
    imeShown: boolean;
    trigger: string;
    goals: string[];
    sampleInputs: string[];
    seedLinks: string[];
    actions: ExploreAction[];
    triedOnState: Set<string>;
    graph: ScreenGraph;
    recentTrace: ExploreStepRecord[];
    creds: ExploreCreds;
    multiStep?: boolean;
    persona?: MobileExplorePersona;
    targetMemory?: string;
    relevantBrdRules?: string[];
    somImageDataUrl?: string;
    targetSkills?: string;
    guidanceOverride?: string;
    featureContext?: string;
    teamKnowledge?: string;
  }): Promise<AiPlanOutcome> {
    const started = Date.now();
    this.stats.calls++;
    const multiStep = Boolean(opts.multiStep);
    const schema = multiStep ? MOBILE_EXPLORE_AI_MULTISTEP_SCHEMA : MOBILE_EXPLORE_AI_SCHEMA;
    const {system, user} = buildAiExplorePrompt({
      ...opts,
      multiStep,
      hasAccountCreds: Boolean(opts.creds.email || opts.creds.password),
      secretNames: opts.creds.secrets ? [...opts.creds.secrets.values()].map(x => ({name: x.name, kind: x.kind})) : undefined,
    });
    (this.stats.promptChars ??= []).push(system.length + user.length);

    const recordModel = (m?: string) => {
      if (m && !this.stats.servedModels.includes(m)) this.stats.servedModels.push(m);
    };

    // Path 1: Sandboxed subscription CLI (e.g. codex:gpt-6-luna) when no multimodal SoM screenshot is attached.
    // A Class 1 job uses it only when the owner approved that exact id for Class 1 (CONTRACTS.md §6, D-30).
    const access = jobModelAccess(this.job);
    const classCheck = isSubscriptionModel(this.model) ? subscriptionAllowedForClass(this.model, access.dataClass, access.class1Subscription) : undefined;
    if (classCheck && !classCheck.allowed && !this.stats.errors.some(e => e.startsWith('class1:')))
      this.stats.errors.push(`class1: ${classCheck.reason}`.slice(0, 160));
    if (!opts.somImageDataUrl && isSubscriptionModel(this.model) && classCheck?.allowed && subscriptionAdmitted(this.model)) {
      try {
        const res = await subscriptionStructured(this.model, `${system}\n\n${user}`, schema, {
          access,
          timeoutMs: 90_000,
          signal: this.signal,
        });
        const latencyMs = Date.now() - started;
        this.stats.totalLatencyMs += latencyMs;
        if (res.tokens) this.stats.tokens += res.tokens;
        recordModel(res.model);
        const parsed = parseAiMultiStepChoice(res.value, opts.actions, opts.seedLinks, opts.creds);
        this.stats.invalidActionIds = (this.stats.invalidActionIds ?? 0) + countInvalidActionIds(res.value, opts.actions);
        if (parsed.action) {
          this.stats.succeeded++;
          return {...parsed, servedBy: res.model, provider: 'subscription', tokens: res.tokens, latencyMs};
        }
        this.stats.failed++;
        return {...parsed, servedBy: res.model, provider: 'subscription', tokens: res.tokens, latencyMs, error: parsed.reason};
      } catch (e: any) {
        if (this.signal?.aborted) throw e;
        this.stats.errors.push(`subscription(${this.model}): ${redactText(String(e?.message ?? e)).slice(0, 140)}`);
      }
    }

    // Path 2: Coordinator free-only metered gateway (tier:vision when Set-of-Mark screenshot is attached, else tier:standard).
    const baseGwModel = isSubscriptionModel(this.model) ? 'tier:standard' : this.model || 'tier:standard';
    const gwModel = opts.somImageDataUrl && baseGwModel === 'tier:standard' ? 'tier:vision' : baseGwModel;
    const session = await this.ensureGateway();
    if (!session) {
      const latencyMs = Date.now() - started;
      this.stats.totalLatencyMs += latencyMs;
      this.stats.failed++;
      return {latencyMs, error: 'Model gateway session unavailable'};
    }

    const makeBody = (modelName: string, withImage: boolean) => ({
      model: modelName,
      max_tokens: multiStep ? 700 : 500,
      tools: [{
        type: 'function',
        function: {
          name: 'choose_mobile_action',
          description: multiStep
            ? 'Choose a 1-3 step safe mobile UI mini-plan for exploration.'
            : 'Choose the next safe mobile UI action for exploration.',
          parameters: schema,
        },
      }],
      tool_choice: {type: 'function', function: {name: 'choose_mobile_action'}},
      messages: [
        {role: 'system', content: system},
        withImage && opts.somImageDataUrl
          ? {
            role: 'user',
            content: [
              {type: 'text', text: user + '\n\n[Set-of-Mark screenshot attached: each red box label [N] matches actionId N in the candidate list. Use visual context to pick unlabeled icons or recover from stalls.]'},
              {type: 'image_url', image_url: {url: opts.somImageDataUrl}},
            ],
          }
          : {role: 'user', content: user},
      ],
    });

    let r = await chat(session, makeBody(gwModel, Boolean(opts.somImageDataUrl)), {timeoutMs: 60_000, signal: this.signal});
    if (!r.ok && opts.somImageDataUrl) {
      // Fall back cleanly to text-only if vision pool is rate-limited/unavailable.
      r = await chat(session, makeBody(baseGwModel, false), {timeoutMs: 60_000, signal: this.signal});
    }

    const latencyMs = Date.now() - started;
    this.stats.totalLatencyMs += latencyMs;
    if (!r.ok) {
      this.stats.failed++;
      this.stats.errors.push(`gateway(${gwModel}): ${redactText(r.error).slice(0, 140)}`);
      return {latencyMs, error: redactText(r.error)};
    }

    const args = toolArgs(r.message, 'choose_mobile_action');
    const tok = Number(r.usage?.total_tokens ?? 0);
    if (Number.isFinite(tok) && tok > 0) this.stats.tokens += tok;
    recordModel(r.servedBy ?? gwModel);
    if (!args || typeof args !== 'object') {
      this.stats.failed++;
      this.stats.errors.push('gateway: missing choose_mobile_action arguments');
      return {latencyMs, servedBy: r.servedBy ?? gwModel, provider: 'gateway', error: 'missing tool call arguments'};
    }
    const parsed = parseAiMultiStepChoice(args, opts.actions, opts.seedLinks, opts.creds);
    this.stats.invalidActionIds = (this.stats.invalidActionIds ?? 0) + countInvalidActionIds(args, opts.actions);
    if (parsed.action) {
      this.stats.succeeded++;
      return {...parsed, servedBy: r.servedBy ?? gwModel, provider: 'gateway', tokens: tok || undefined, latencyMs};
    }
    this.stats.failed++;
    return {...parsed, servedBy: r.servedBy ?? gwModel, provider: 'gateway', tokens: tok || undefined, latencyMs, error: parsed.reason};
  }
}

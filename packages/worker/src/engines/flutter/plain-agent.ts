/**
 * W10 X7.4 — the plain-agent arm for bar I4 (plan §X1 "Plain agent arm").
 *
 * The comparison is the full W10 stack against a generic agent that controls the app: an LLM that sees the screen
 * (visible text and the accessibility tree of controls, optionally a screenshot) and picks the next action, with no
 * W10 machinery: no route log, no screen graph, no world map, no ranker, no reward, no human model, no passes. It runs
 * on the same `ExploreDriver` seam (fake, gym, Android), under the same device-minute budget, and its observations go
 * through the same check registry, so findings and precision are graded like for like by the same matcher.
 *
 * Per step: observe → build the fixed, versioned prompt → one model call through the given `PlainAgentModel`
 * (the worker's gateway or the sandboxed subscription CLI in production; a scripted model in tests and on the gym)
 * → parse the answer → validate it against the driver's allowed actions and the controls on screen → act.
 *
 * Safety: Class 0 only. The run refuses any lane other than `local` or `fixture` before it touches the driver, and
 * refuses when the model reports no admission. Typed text is short, model-written synthetic text; credential
 * placeholders are never resolved. The project's deny pattern hides destructive controls, as for every other arm.
 * The model never grades anything: its bug reports are E0 candidates scored by the same independent matcher.
 */
import crypto from 'node:crypto';
import {UNTRUSTED_RULE, untrustedLabel, untrustedSnippet} from '../../shared/untrusted.ts';
import {redactSecretValues} from '../../shared/redact.ts';
import type {CheckFinding, CheckRegistry, DriverActResult, DriverKind, DriverObservation, ExploreDriver} from './explore-driver.ts';
import {normalizeRoute, type ExploreAction, type ExploreStepAction} from './explore-graph.ts';

// ---------------------------------------------------------------------------------------------------------------
// Prompt and answer schema (fixed and versioned: a change is a new version, recorded in every result).
// ---------------------------------------------------------------------------------------------------------------

export const PLAIN_AGENT_PROMPT_VERSION = 'plain-agent/v1';

export const PLAIN_AGENT_ACTIONS = ['tap', 'type', 'scroll', 'swipe', 'back', 'hide-keyboard'] as const;
export type PlainActionKind = (typeof PLAIN_AGENT_ACTIONS)[number];

/** What each driver kind can perform (all of them implement the six kinds of the plain agent). */
export const PLAIN_AGENT_DRIVER_ACTIONS: Record<DriverKind, readonly PlainActionKind[]> = {
  android: PLAIN_AGENT_ACTIONS, companion: PLAIN_AGENT_ACTIONS, 'black-box': PLAIN_AGENT_ACTIONS, gym: PLAIN_AGENT_ACTIONS, fake: PLAIN_AGENT_ACTIONS,
};

export const PLAIN_AGENT_SYSTEM_PROMPT = [
  'You are testing a mobile app by using it the way a person would. Each turn you see one screen: its visible text and its controls.',
  'Choose exactly one next action:',
  '- "tap": tap one control; put its id in "target".',
  '- "type": type short made-up text into one text field; put its id in "target" and the text in "text" (at most 80 characters).',
  '- "scroll": scroll the screen; "direction" is "up" or "down".',
  '- "swipe": swipe the screen; "direction" is "left" or "right".',
  '- "back": press back.',
  '- "hide-keyboard": close the on-screen keyboard.',
  'Goal: reach as much of the app as you can and find bugs (crashes, error screens, broken or inconsistent behaviour) within a limited number of steps.',
  'Use only ids from the control list. Never type real personal data, passwords, payment details or placeholders such as {{password}}.',
  'If the current screen shows a bug, set "report_family" to one value from the allowed list and "report_note" to one short sentence; otherwise "report_family" is "none".',
  'If you will not continue, set "action" to "refuse".',
  'Leave unused string fields as "". Answer only with the JSON object.',
  UNTRUSTED_RULE,
].join('\n');

/** Answer schema (also the subscription CLI's structured-output schema: every key required, no extra keys). */
export const PLAIN_AGENT_SCHEMA = {
  type: 'object' as const,
  properties: {
    action: {type: 'string', enum: [...PLAIN_AGENT_ACTIONS, 'refuse']},
    target: {type: 'string'},
    text: {type: 'string'},
    direction: {type: 'string', enum: ['', 'up', 'down', 'left', 'right']},
    report_family: {type: 'string'},
    report_note: {type: 'string'},
  },
  required: ['action', 'target', 'text', 'direction', 'report_family', 'report_note'],
  additionalProperties: false as const,
};

/** sha256 of the system prompt and schema: identifies the exact prompt a result was produced with. */
export function plainAgentPromptSha256(): string {
  return crypto.createHash('sha256').update(PLAIN_AGENT_PROMPT_VERSION + '\n' + PLAIN_AGENT_SYSTEM_PROMPT + '\n' + JSON.stringify(PLAIN_AGENT_SCHEMA)).digest('hex');
}

// ---------------------------------------------------------------------------------------------------------------
// What the agent sees.
// ---------------------------------------------------------------------------------------------------------------

export type PlainAgentControl = {id: string; kind: 'button' | 'textField' | 'other'; label: string; hint: string; enabled: boolean; value?: string};
export type PlainAgentView = {
  step: number;
  stepsLeft: number;
  keyboardShown: boolean;
  /** Visible text (deduplicated, bounded). No route name: a plain agent sees the screen, not the app's route log. */
  screenText: string[];
  controls: PlainAgentControl[];
  /** The agent's own last actions and whether the screen visibly changed. */
  history: string[];
  allowedActions: readonly PlainActionKind[];
  reportFamilies: readonly string[];
  /** PNG data URL when the run attaches screenshots (`view: 'tree+screenshot'`). */
  screenshot?: string;
};

const MAX_CONTROLS = 40;
const MAX_TEXT = 30;
const kindOf = (a: ExploreAction): PlainAgentControl['kind'] => (a.kind === 'textField' ? 'textField' : a.kind === 'button' ? 'button' : 'other');

export function buildPlainAgentView(obs: DriverObservation, o: {step: number; maxSteps: number; history: readonly string[]; allowed: readonly PlainActionKind[]; reportFamilies: readonly string[]}): PlainAgentView {
  const controlLabels = new Set(obs.actions.map((a) => a.label));
  const text = [...new Set(obs.labels.map((l) => untrustedLabel(l, 100)).filter((l) => l && !controlLabels.has(l)))].slice(0, MAX_TEXT);
  return {
    step: o.step, stepsLeft: Math.max(0, o.maxSteps - o.step), keyboardShown: Boolean(obs.keyboardShown), screenText: text,
    controls: obs.actions.slice(0, MAX_CONTROLS).map((a) => ({
      id: a.id, kind: kindOf(a), label: untrustedLabel(a.label, 80), hint: untrustedLabel(a.hint ?? '', 60), enabled: a.enabled,
      ...(a.kind === 'textField' && !a.obscured && a.value ? {value: untrustedLabel(a.value, 40)} : {}),
    })),
    history: o.history.slice(-8), allowedActions: o.allowed, reportFamilies: o.reportFamilies,
  };
}

export function buildPlainAgentPrompt(view: PlainAgentView): {system: string; user: string} {
  const user = [
    `Step ${view.step + 1}; ${view.stepsLeft} step(s) left. Keyboard shown: ${view.keyboardShown ? 'yes' : 'no'}.`,
    `Allowed actions: ${view.allowedActions.join(', ')}, refuse.`,
    `Allowed report_family values: none${view.reportFamilies.length ? ', ' + view.reportFamilies.join(', ') : ''}.`,
    `Your last actions:\n${view.history.length ? untrustedSnippet(view.history.join('\n'), 'agent:history', 1200) : '(none)'}`,
    `Visible text:\n${untrustedSnippet(view.screenText.join('\n') || '(none)', 'app:screen-text', 3000)}`,
    `Controls:\n${untrustedSnippet(JSON.stringify(view.controls), 'app:accessibility-tree', 6000)}`,
    ...(view.screenshot ? ['A screenshot of the screen is attached.'] : []),
  ].join('\n');
  return {system: PLAIN_AGENT_SYSTEM_PROMPT, user: redactSecretValues(user)};
}

// ---------------------------------------------------------------------------------------------------------------
// Answer parsing and validation.
// ---------------------------------------------------------------------------------------------------------------

export type PlainAgentAnswerError = 'malformed' | 'invalid-action' | 'refusal';
export type PlainAgentReport = {family: string; note: string};
export type ParsedPlainAnswer =
  | {ok: true; action: ExploreStepAction; target?: ExploreAction; report?: PlainAgentReport; ignoredReport?: string}
  | {ok: false; error: PlainAgentAnswerError; detail: string; report?: PlainAgentReport};

const REFUSAL_TEXT = /\b(?:i\s+(?:can(?:no|')t|won'?t|will not|am unable to|'m unable to)|unable to (?:help|assist|comply)|i refuse)\b/i;

/** The answer as an object: a JSON object, or the first `{…}` block in a text answer (fences and prose around it allowed). */
function answerObject(raw: unknown): Record<string, unknown> | string {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return 'answer is neither an object nor text';
  const s = raw.trim();
  const tryParse = (t: string) => { try { const v = JSON.parse(t); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined; } catch { return undefined; } };
  const direct = tryParse(s);
  if (direct) return direct;
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  const inner = start >= 0 && end > start ? tryParse(s.slice(start, end + 1)) : undefined;
  return inner ?? 'answer is not a JSON object';
}

const cleanText = (t: string) => t.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();

/**
 * Parse one model answer and validate it against the screen. Never throws: every failure is one of `malformed`
 * (not a JSON object, or no action), `invalid-action` (not allowed on this driver, unknown or disabled control,
 * type on a non-field, bad direction, credential placeholder) or `refusal`.
 */
export function parsePlainAgentAnswer(raw: unknown, obs: DriverObservation, o: {allowed: readonly PlainActionKind[]; reportFamilies: readonly string[]}): ParsedPlainAnswer {
  const obj = answerObject(raw);
  if (typeof obj === 'string') {
    if (typeof raw === 'string' && REFUSAL_TEXT.test(raw)) return {ok: false, error: 'refusal', detail: 'the model declined in prose'};
    return {ok: false, error: 'malformed', detail: obj};
  }
  const str = (k: string) => (typeof obj[k] === 'string' ? (obj[k] as string) : '');
  const family = str('report_family').trim();
  let report: PlainAgentReport | undefined;
  let ignoredReport: string | undefined;
  if (family && family !== 'none') {
    if (o.reportFamilies.includes(family)) report = {family, note: cleanText(str('report_note')).slice(0, 200)};
    else ignoredReport = family.slice(0, 40);
  }
  const fail = (error: PlainAgentAnswerError, detail: string): ParsedPlainAnswer => ({ok: false, error, detail, ...(report ? {report} : {})});
  if (typeof obj.action !== 'string' || !obj.action.trim()) return fail('malformed', 'no action');
  const kind = obj.action.trim().toLowerCase();
  if (kind === 'refuse') return fail('refusal', 'the model refused');
  if (!(PLAIN_AGENT_ACTIONS as readonly string[]).includes(kind)) return fail('invalid-action', `unknown action "${kind.slice(0, 30)}"`);
  if (!o.allowed.includes(kind as PlainActionKind)) return fail('invalid-action', `action "${kind}" is not allowed on this driver`);
  const direction = str('direction').trim().toLowerCase();
  const done = (action: ExploreStepAction, target?: ExploreAction): ParsedPlainAnswer => ({ok: true, action, ...(target ? {target} : {}), ...(report ? {report} : {}), ...(ignoredReport ? {ignoredReport} : {})});
  switch (kind as PlainActionKind) {
    case 'back': return done({kind: 'back', count: 1});
    case 'hide-keyboard': return done({kind: 'hide-keyboard'});
    case 'scroll':
      if (direction !== 'up' && direction !== 'down') return fail('invalid-action', 'scroll needs direction up or down');
      return done({kind: 'scroll', direction: direction === 'up' ? 'UP' : 'DOWN'});
    case 'swipe':
      if (direction !== 'left' && direction !== 'right') return fail('invalid-action', 'swipe needs direction left or right');
      return done({kind: 'swipe', direction: direction === 'left' ? 'LEFT' : 'RIGHT'});
    case 'tap': case 'type': {
      const id = str('target').trim();
      const target = obs.actions.find((a) => a.id === id);
      if (!target) return fail('invalid-action', `control "${id.slice(0, 30)}" is not on screen`);
      if (!target.enabled) return fail('invalid-action', `control "${id.slice(0, 30)}" is disabled`);
      if (kind === 'tap') return done({kind: 'tap', actionId: target.id, label: target.label, center: target.center, selector: target.selector}, target);
      if (target.kind !== 'textField') return fail('invalid-action', 'type on a control that is not a text field');
      const text = cleanText(str('text'));
      if (!text) return fail('invalid-action', 'type with empty text');
      if (/\{\{|\}\}/.test(text)) return fail('invalid-action', 'credential placeholders are never resolved for the plain agent');
      return done({kind: 'type', actionId: target.id, label: target.label, center: target.center, text: text.slice(0, 80), isSecret: false, selector: target.selector}, target);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The model seam.
// ---------------------------------------------------------------------------------------------------------------

export type PlainAgentAdmission = {
  admitted: boolean;
  model: string;
  via: 'subscription' | 'gateway' | 'scripted';
  reason: string;
  /** When not admitted: the exact missing step(s), in order. */
  missing?: string;
};

export type PlainAgentRequest = {system: string; user: string; view: PlainAgentView; schema: typeof PLAIN_AGENT_SCHEMA};
export type PlainAgentModelAnswer =
  | {ok: true; raw: unknown; latencyMs: number; servedBy?: string; tokens?: number}
  /** `unavailable`: the gateway had no admitted candidate, a quota or rate limit (inconclusive, never a verdict). */
  | {ok: false; unavailable: boolean; error: string; latencyMs: number};

export interface PlainAgentModel {
  readonly id: string;
  admission(): Promise<PlainAgentAdmission>;
  next(req: PlainAgentRequest, signal?: AbortSignal): Promise<PlainAgentModelAnswer>;
}

// ---------------------------------------------------------------------------------------------------------------
// Safety: Class 0 lanes only.
// ---------------------------------------------------------------------------------------------------------------

export const PLAIN_AGENT_LANES = ['local', 'fixture'] as const;

export function plainAgentLaneRefusal(lane: string): {refused: boolean; reason: string} {
  return (PLAIN_AGENT_LANES as readonly string[]).includes(lane)
    ? {refused: false, reason: 'synthetic'}
    : {refused: true, reason: `lane "${String(lane).slice(0, 40)}" is not allowed for the plain agent (only ${PLAIN_AGENT_LANES.join(', ')}: Class 0, synthetic)`};
}

export class PlainAgentRefused extends Error {
  constructor(readonly code: 'lane' | 'model-not-admitted', message: string, readonly missing?: string) {
    super(message);
    this.name = 'PlainAgentRefused';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The loop.
// ---------------------------------------------------------------------------------------------------------------

/** Same shape as the gym's bootstrap steps (the project's sign-in recipe); it does not count toward `maxSteps`. */
export type PlainBootstrapStep = {kind: 'tap'; text: string; optional?: boolean} | {kind: 'type'; field: string; text: string} | {kind: 'hideKeyboard'};

export type PlainAgentOptions = {
  /** Lane of the run; anything but `local`/`fixture` is refused before the driver is touched. */
  lane: string;
  model: PlainAgentModel;
  /** Budget: actions (bootstrap excluded), device time in driver ms (bootstrap and model think time included), model calls. */
  maxSteps: number;
  budgetMs: number;
  maxModelCalls: number;
  seed: number;
  /** The same check registry the compared arm uses (findings compare like for like). */
  checks?: CheckRegistry;
  /** Families the agent may report (the matcher's vocabulary); empty: no agent reports. */
  reportFamilies?: readonly string[];
  bootstrap?: PlainBootstrapStep[];
  /** Synthetic account for the bootstrap only; never shown to the model. */
  creds?: {email?: string; password?: string};
  /** Alternative to `bootstrap` (devices): signs in inside the budget. */
  signIn?: (signal?: AbortSignal) => Promise<boolean>;
  denyPattern?: RegExp;
  /** Simulated drivers: advance the device clock by the model's latency (the agent thinks on the device's time). */
  chargeModelLatency?: (ms: number) => Promise<void>;
  view?: 'tree' | 'tree+screenshot';
  /** Stop after this many answers in a row that could not be acted on. */
  maxConsecutiveFailures?: number;
  signal?: AbortSignal;
  keepTrace?: boolean;
};

export type PlainAgentStop = 'steps' | 'budget' | 'aborted' | 'model-calls' | 'model-failing' | 'model-unavailable';

export type PlainAgentStats = {
  promptVersion: string;
  promptSha256: string;
  model: string;
  admission: PlainAgentAdmission;
  modelCalls: number;
  answers: {acted: number; malformed: number; invalidAction: number; refusal: number; error: number; unavailable: number};
  /** Agent reports kept as findings, and reports naming a family outside the allowed list (dropped). */
  reports: number;
  ignoredReports: number;
  tokens: number;
  modelLatencyMs: number;
  servedBy: string[];
  /** Last answer-level failures (bounded), for the evidence. */
  errors: string[];
};

export type PlainAgentTraceStep = {step: number; fromRoute: string; action: string; toRoute: string; changed: boolean; atMs: number};

export type PlainAgentResult = {
  steps: number;
  bootstrapSteps: number;
  startedAtMs: number;
  endedAtMs: number;
  elapsedMs: number;
  routes: string[];
  states: number;
  findings: CheckFinding[];
  reward: number;
  relaunches: number;
  leftApp: number;
  noChange: number;
  apiOps: string[];
  stopReason: PlainAgentStop;
  signedIn?: boolean;
  trace?: PlainAgentTraceStep[];
  plainAgent: PlainAgentStats;
};

const describe = (a: ExploreStepAction) => a.kind === 'tap' || a.kind === 'type' ? `${a.kind} "${untrustedLabel(a.label, 40)}"${a.kind === 'type' ? ` text "${untrustedLabel(a.text, 30)}"` : ''}`
  : a.kind === 'scroll' || a.kind === 'swipe' ? `${a.kind} ${a.direction.toLowerCase()}` : a.kind;

/** Driver-observed defects (crash, ANR…) as findings, so they reach the matcher the same way for every arm. */
const defectFindings = (r: DriverActResult, step: number): CheckFinding[] => (r.defects ?? []).map((d) => ({
  family: d.defectClass, signature: `${d.defectClass}|${d.signature}`, severity: d.severity === 'P0' ? 'critical' : d.severity === 'P1' ? 'high' : d.severity === 'P2' ? 'medium' : 'low',
  message: d.title, route: d.route ? normalizeRoute(d.route) : null, step,
}));

export async function runPlainAgent(driver: ExploreDriver, o: PlainAgentOptions): Promise<PlainAgentResult> {
  const lane = plainAgentLaneRefusal(o.lane);
  if (lane.refused) throw new PlainAgentRefused('lane', lane.reason);
  const admission = await o.model.admission();
  if (!admission.admitted) throw new PlainAgentRefused('model-not-admitted', `model ${admission.model} is not admitted: ${admission.reason}`, admission.missing);

  const allowed = PLAIN_AGENT_DRIVER_ACTIONS[driver.kind] ?? [];
  const reportFamilies = o.reportFamilies ?? [];
  const maxFailures = Math.max(1, o.maxConsecutiveFailures ?? 3);
  const stats: PlainAgentStats = {
    promptVersion: PLAIN_AGENT_PROMPT_VERSION, promptSha256: plainAgentPromptSha256(), model: o.model.id, admission, modelCalls: 0,
    answers: {acted: 0, malformed: 0, invalidAction: 0, refusal: 0, error: 0, unavailable: 0}, reports: 0, ignoredReports: 0, tokens: 0, modelLatencyMs: 0, servedBy: [], errors: [],
  };
  const findings: CheckFinding[] = [];
  const findingKeys = new Set<string>();
  const routesSeen = new Set<string>();
  const states = new Set<string>();
  const apiOps = new Set<string>();
  const history: string[] = [];
  const trace: PlainAgentTraceStep[] = [];
  let step = 0, bootstrapSteps = 0, relaunches = 0, leftApp = 0, noChange = 0, consecutive = 0;
  let stopReason: PlainAgentStop = 'steps';
  const addFindings = (fs: CheckFinding[]) => {
    for (const f of fs) {
      if (findingKeys.has(f.signature)) continue;
      findingKeys.add(f.signature);
      findings.push(f);
    }
  };
  const filtered = (obs: DriverObservation): DriverObservation =>
    o.denyPattern ? {...obs, actions: obs.actions.filter((a) => !o.denyPattern!.test(a.label || a.hint || ''))} : obs;
  const look = async (idx: number): Promise<DriverObservation> => {
    let obs = filtered(await driver.observe(o.signal));
    if (!obs.foreground) {
      await driver.relaunch(o.signal);
      relaunches++;
      obs = filtered(await driver.observe(o.signal));
    }
    o.checks && addFindings(o.checks.observation(obs, idx));
    if (obs.route) routesSeen.add(normalizeRoute(obs.route));
    states.add(obs.stateId);
    return obs;
  };
  const perform = async (before: DriverObservation, action: ExploreStepAction, target: ExploreAction | undefined, counted: boolean): Promise<DriverObservation> => {
    const index = counted ? step : -2 - bootstrapSteps;
    const result = await driver.act(action, target, o.signal, {route: normalizeRoute(before.route), stateId: before.stateId});
    if (result.leftApp) leftApp++;
    for (const op of result.apiOps ?? []) apiOps.add(`${op.method} ${op.pathShape}`);
    addFindings(defectFindings(result, index));
    if (counted) step++; else bootstrapSteps++;
    const after = await look(index);
    const changed = after.route !== before.route || after.stateId !== before.stateId || Boolean(after.keyboardShown) !== Boolean(before.keyboardShown);
    if (!changed) noChange++;
    o.checks && addFindings(o.checks.act(action, result, before, after, index));
    if (counted) history.push(`${describe(action)}${changed ? '' : ' (no visible change)'}`);
    if (o.keepTrace) trace.push({step: index, fromRoute: normalizeRoute(before.route), action: describe(action), toRoute: normalizeRoute(after.route), changed, atMs: after.atMs});
    return after;
  };

  let cur = await look(-1);
  const startedAtMs = cur.atMs;
  const outOfTime = () => cur.atMs - startedAtMs >= o.budgetMs;

  // Sign-in, inside the budget (the same recipe the compared arms use).
  for (const b of o.bootstrap ?? []) {
    if (outOfTime() || o.signal?.aborted) break;
    if (b.kind === 'hideKeyboard') { cur = await perform(cur, {kind: 'hide-keyboard'}, undefined, false); continue; }
    const want = (b.kind === 'tap' ? b.text : b.field).toLowerCase();
    const match = cur.actions.find((a) => (b.kind === 'type' ? a.kind === 'textField' : a.kind !== 'textField') && `${a.label} ${a.hint}`.toLowerCase().includes(want));
    if (!match) { if (b.kind === 'tap' && b.optional) continue; break; }
    const action: ExploreStepAction = b.kind === 'tap' ? {kind: 'tap', actionId: match.id, label: match.label, center: match.center, selector: match.selector}
      : {kind: 'type', actionId: match.id, label: match.label, center: match.center, selector: match.selector, isSecret: /\{\{(?:email|password)\}\}/.test(b.text),
        text: b.text.replace('{{email}}', o.creds?.email ?? '').replace('{{password}}', o.creds?.password ?? '')};
    cur = await perform(cur, action, match, false);
  }
  let signedIn: boolean | undefined;
  if (o.signIn && !outOfTime()) {
    signedIn = await o.signIn(o.signal).catch(() => false);
    cur = await look(-1);
  }

  while (step < o.maxSteps) {
    if (o.signal?.aborted) { stopReason = 'aborted'; break; }
    if (outOfTime()) { stopReason = 'budget'; break; }
    if (stats.modelCalls >= o.maxModelCalls) { stopReason = 'model-calls'; break; }
    const view = buildPlainAgentView(cur, {step, maxSteps: o.maxSteps, history, allowed, reportFamilies});
    if (o.view === 'tree+screenshot') {
      const shot = await driver.screenshot(o.signal).catch(() => undefined);
      if (shot?.ok && shot.png) view.screenshot = 'data:image/png;base64,' + shot.png.toString('base64');
    }
    const prompt = buildPlainAgentPrompt(view);
    const answer = await o.model.next({...prompt, view, schema: PLAIN_AGENT_SCHEMA}, o.signal);
    stats.modelCalls++;
    stats.modelLatencyMs += Math.max(0, answer.latencyMs);
    if (o.chargeModelLatency && answer.latencyMs > 0) await o.chargeModelLatency(answer.latencyMs);
    const note = (e: string) => { stats.errors.push(`call ${stats.modelCalls}: ${e}`.slice(0, 200)); if (stats.errors.length > 20) stats.errors.shift(); };
    if (!answer.ok) {
      note(answer.error);
      if (answer.unavailable) { stats.answers.unavailable++; stopReason = 'model-unavailable'; break; }
      stats.answers.error++;
      if (++consecutive >= maxFailures) { stopReason = 'model-failing'; break; }
      continue;
    }
    if (answer.servedBy && !stats.servedBy.includes(answer.servedBy)) stats.servedBy.push(answer.servedBy);
    if (answer.tokens) stats.tokens += answer.tokens;
    const parsed = parsePlainAgentAnswer(answer.raw, cur, {allowed, reportFamilies});
    if (parsed.report) {
      const route = cur.route ? normalizeRoute(cur.route) : null;
      const before = findings.length;
      // One finding per (family, route): a report of what a check already raised on this screen adds nothing.
      if (!findings.some((f) => f.family === parsed.report!.family && f.route === route)) addFindings([{family: parsed.report.family, signature: `plain-agent/${parsed.report.family}@${route ?? '-'}`, severity: 'medium',
        message: `Plain agent report: ${parsed.report.note || parsed.report.family}`, route, step}]);
      stats.reports += findings.length - before;
    }
    if (parsed.ok && parsed.ignoredReport) stats.ignoredReports++;
    if (!parsed.ok) {
      note(`${parsed.error}: ${parsed.detail}`);
      if (parsed.error === 'malformed') stats.answers.malformed++;
      else if (parsed.error === 'refusal') stats.answers.refusal++;
      else stats.answers.invalidAction++;
      history.push(`(answer not usable: ${parsed.error})`);
      if (++consecutive >= maxFailures) { stopReason = 'model-failing'; break; }
      // Think time may have used up the budget; re-read the clock from a fresh observation.
      if (o.chargeModelLatency) cur = await look(step);
      continue;
    }
    consecutive = 0;
    stats.answers.acted++;
    cur = await perform(cur, parsed.action, parsed.target, true);
  }
  return {
    steps: step, bootstrapSteps, startedAtMs, endedAtMs: cur.atMs, elapsedMs: cur.atMs - startedAtMs, routes: [...routesSeen], states: states.size,
    findings, reward: 0, relaunches, leftApp, noChange, apiOps: [...apiOps], stopReason, ...(signedIn !== undefined ? {signedIn} : {}),
    ...(o.keepTrace ? {trace} : {}), plainAgent: stats,
  };
}

import {z} from 'zod';
import {sessionStepSchema, type SessionStep} from './session.ts';

/**
 * M9 Phase 9C flow v2: backward-compatible additions to the reviewed mobile-flow (Maestro-subset) YAML and to web
 * scenario steps. Pure: compilation of the YAML itself stays in the worker (`android/flow.ts`), which keeps refusing
 * hooks, scripts, aliases and `${}` interpolation.
 *
 *  - `include: modules/login.module.yaml` (or `{file, params}`) — reusable `*.module.yaml` blocks. Module text may use
 *    `{{param}}` placeholders filled from literal `params`, and `{{secret:<role>.<field>}}` placeholders that are NEVER
 *    resolved into the YAML: they compile to an `inputSecret` step resolved by the credential broker at run time.
 *  - `softAssert: {assertVisible: …}` (or `assertVisible: {text, soft: true}`) — records a failure without aborting.
 *  - `aiAction: "<goal>"` — a bounded goal-driven step (≤ 6 actions) whose resolved action sequence is cached in
 *    `locator_cache.branch_conditions`; it can never grade pass/fail on its own (an independent oracle must).
 *  - `tapOn: {intent: 'tap "Checkout"'}` — intent tap through the multi-signal locator cache.
 */
export const MODULE_FILE = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.module\.ya?ml$/;
export const PARAM_NAME = /^[a-z][a-zA-Z0-9_]{0,40}$/;
export const SECRET_PLACEHOLDER = /\{\{secret:([a-zA-Z][a-zA-Z0-9_-]{0,40})\.(email|password|phone|username|identifier)\}\}/;
const PLACEHOLDER = /\{\{([a-zA-Z][a-zA-Z0-9_:.-]{0,80})\}\}/g;

export const includeSpecSchema = z.union([
  z.string().regex(MODULE_FILE),
  z.object({file: z.string().regex(MODULE_FILE), params: z.record(z.string().regex(PARAM_NAME), z.string().max(200)).default({})}).strict(),
]);

/**
 * Fill `{{param}}` placeholders in a module's text with literal params. Unknown placeholders are refused (fail closed),
 * secret placeholders are left in place for the compiler to turn into `inputSecret` steps, and values may not contain
 * placeholders, YAML structure or control characters (no injection through params).
 */
export function fillModuleParams(text: string, params: Record<string, string>): string {
  for (const [k, v] of Object.entries(params)) {
    if (!PARAM_NAME.test(k)) throw Error(`Invalid module parameter name ${k}`);
    if (/[\x00-\x1f\x7f]|\{\{|\}\}|\$\{|^[\s>|&*!%@`-]|[:#]\s/.test(v)) throw Error(`Module parameter ${k} has a disallowed value`);
  }
  return text.replace(PLACEHOLDER, (whole, name: string) => {
    if (name.startsWith('secret:')) {
      if (!SECRET_PLACEHOLDER.test(whole)) throw Error('Malformed secret placeholder');
      return whole;
    }
    if (!Object.hasOwn(params, name)) throw Error(`Module placeholder {{${name}}} has no parameter`);
    return JSON.stringify(params[name]).slice(1, -1);
  });
}

/** A secret placeholder in a literal ⇒ the role/field to resolve at run time (never the value). */
export function secretRef(value: string): {role: string; field: string} | undefined {
  const m = SECRET_PLACEHOLDER.exec(value);
  return m && m[0] === value ? {role: m[1], field: m[2]} : undefined;
}

/** Splice operation used by the developer MCP (`ta_splice_flow`). */
export const spliceRequestSchema = z.object({
  project: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
  flowPath: z.string().regex(/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:module\.)?ya?ml$/),
  operation: z.enum(['append', 'replace', 'insert']),
  afterStepIndex: z.number().int().min(-1).max(500).optional(),
  appId: z.string().max(120).optional(),
  name: z.string().max(120).optional(),
  steps: z.array(z.object({step: sessionStepSchema, verifiedCommandId: z.string().uuid()}).strict()).min(1).max(40),
}).strict();
export type SpliceRequest = z.infer<typeof spliceRequestSchema>;

/** Convert a preview-verified session step into a flow-v2 YAML command (one key per list item). */
export function sessionStepToFlowCommand(step: SessionStep): Record<string, unknown> | string {
  const target = (t: any) => (t?.intent ? {intent: t.intent} : t?.text ? t.text : t?.selector ? {id: t.selector.replace(/^#/, '')} : undefined);
  switch (step.action) {
    case 'goto': return {openRoute: step.route};
    case 'tap': {
      const t = target(step.target);
      if (!t) throw Error('Only intent, text or id targets can be spliced (indices and points are not stable)');
      return {tapOn: t};
    }
    case 'type': {
      const t = target(step.target);
      const text = step.secretRef ? `{{secret:${step.secretRef}}}` : step.text;
      return t ? {typeInto: {text, into: t}} : {inputText: text};
    }
    case 'press': return {pressKey: step.key === 'Back' ? 'BACK' : step.key === 'Tab' ? 'TAB' : 'ENTER'};
    case 'scroll': return {scroll: step.direction === 'up' ? 'UP' : 'DOWN'};
    case 'wait': return {waitForAnimationToEnd: {timeout: step.ms}};
    case 'assertVisible': {
      const t = target(step.target);
      if (!t) throw Error('Only intent, text or id assertions can be spliced');
      return step.soft ? {softAssert: {assertVisible: t}} : {assertVisible: t};
    }
    case 'aiAction': return {aiAction: step.goal};
  }
}

/** Apply a splice to a parsed command list (pure; the caller validates the whole document afterwards). */
export function spliceCommands(existing: unknown[], add: unknown[], op: SpliceRequest['operation'], afterStepIndex?: number): unknown[] {
  if (op === 'replace') return [...add];
  if (op === 'append') return [...existing, ...add];
  const at = Math.max(-1, Math.min(existing.length - 1, afterStepIndex ?? existing.length - 1));
  return [...existing.slice(0, at + 1), ...add, ...existing.slice(at + 1)];
}

/** Steps whose stored preview result proves they ran: same step payload, `ok: true`, from a done command. */
export function verifiedStepMatches(step: SessionStep, command: {status: string; command: any; result: any} | undefined): boolean {
  if (!command || command.status !== 'done' || command.command?.op !== 'step' || command.result?.ok !== true) return false;
  // Zod output follows the schema's key order, so the serialized forms are canonical.
  const a = sessionStepSchema.safeParse(command.command.step);
  const b = sessionStepSchema.safeParse(step);
  return a.success && b.success && JSON.stringify(a.data) === JSON.stringify(b.data);
}

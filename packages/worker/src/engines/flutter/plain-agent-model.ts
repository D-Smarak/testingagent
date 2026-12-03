/**
 * W10 X7.4 — models for the plain-agent arm (`plain-agent.ts`).
 *
 *  - `gatewayPlainAgentModel`: the production path, through the existing abstractions only. A subscription role model
 *    (`claude:*`, `codex:*`; on Contabo `claude:claude-haiku-5-5`, D-29) runs tool-less in the sandbox through
 *    `subscriptionStructured`, and is admitted only as `subscriptionAdmitted` says (Claude: a passing live probe within
 *    14 days). Any other id (`tier:standard`, a pooled free model) goes through the coordinator's metered gateway with
 *    a job-scoped token (`modelSession` + `chat`); the coordinator admits and routes per call, and an "unavailable"
 *    answer stops the run as `model-unavailable`. The model is the `explorer` role from settings (`job.modelRoles`).
 *  - `scriptedPlainAgentModel`: a deterministic stand-in (fixed answers, or a seeded policy that reads only the view),
 *    for unit tests and the gym arm. It makes no network call.
 *
 * Class 0 only (CONTRACTS §6): the plain-agent loop refuses every lane but `local`/`fixture` before any call.
 */
import fs from 'node:fs';
import {deriveSeed, mulberry32} from '../../../../contracts/src/experiment-stats.ts';
import {isSubscriptionModel, SUBSCRIPTION_PROBE_MAX_AGE_DAYS} from '../../../../contracts/src/models.ts';
import {claudeTokenFile, codexAuthFile, readProbes, subscriptionAdmitted, subscriptionStructured, type SubscriptionProbe} from '../../repair/codex-review.ts';
import {chat, modelSession, toolArgs, type ChatResult, type ModelSession} from '../../shared/model.ts';
import {run} from '../../runtime.ts';
import {redactText} from '../../shared/redact.ts';
import type {PlainAgentAdmission, PlainAgentModel, PlainAgentModelAnswer, PlainAgentRequest, PlainAgentView} from './plain-agent.ts';

/** The subscription model D-29 names for the `explorer` role on Contabo. */
export const D29_EXPLORER_MODEL = 'claude:claude-haiku-5-5';

/** The explorer role model, the way the mobile-explore engine resolves it (job input, then settings, then the tier). */
export const plainAgentModelId = (job?: {input?: {model?: string}; modelRoles?: {explorer?: string}}, explicit?: string) =>
  explicit || job?.input?.model || job?.modelRoles?.explorer || 'tier:standard';

export type AdmissionFacts = {
  /** The subscription sign-in file exists and is not empty (presence only; never read). */
  signIn: boolean;
  /** The CLI sandbox starts for this user (bubblewrap on Linux, Seatbelt on macOS); `undefined`: not checked. */
  sandbox?: boolean;
  /** A passing live admission probe within the window. */
  probe: boolean;
};

/**
 * The exact owner/agent steps still missing before `model` may serve the plain agent. Empty when nothing is missing.
 * For Claude these are the three D-29 steps; Codex is owner-approved and needs only its sign-in and the sandbox.
 */
export function plainAgentMissingSteps(model: string, facts: AdmissionFacts): string[] {
  if (!isSubscriptionModel(model)) return [];
  const cli = model.split(':')[0];
  const steps: string[] = [];
  if (!facts.signIn) {
    steps.push(cli === 'claude'
      ? 'owner, on this host as ta-svc: run `claude setup-token` and save the token to ~/.config/testingagent/claude-oauth-token (mode 0600, D-29)'
      : 'owner, as ta-svc: sign in to Codex so ~/.codex/auth.json exists (subscription sign-in, never an API key)');
  }
  // Not started (a dry run) while another step is missing: name it too, marked unchecked, so the owner sees every step.
  const sandboxUnchecked = facts.sandbox === undefined && (!facts.signIn || (cli === 'claude' && !facts.probe));
  if (facts.sandbox === false || sandboxUnchecked) {
    const unchecked = sandboxUnchecked ? ' (not started in a dry run: needed only if the sandbox does not start for ta-svc)' : '';
    steps.push(process.platform === 'darwin'
      ? `owner: the Seatbelt sandbox (/usr/bin/sandbox-exec) must start for this user${unchecked}`
      : `owner: install the AppArmor profile for /usr/bin/bwrap so the sandbox starts for ta-svc (Ubuntu 24.04 restricts unprivileged user namespaces; K2.1 step 2 in docs/fleet/sites/contabo/CHANGELOG.md)${unchecked}`);
  }
  if (cli === 'claude' && !facts.probe) {
    steps.push(`agent, after the steps above: run the admission probe \`node_modules/.bin/tsx scripts/phase-a/subscription-probe.ts ${model}\` as ta-svc; it must pass within ${SUBSCRIPTION_PROBE_MAX_AGE_DAYS} days`);
  }
  return steps;
}

const nonEmptyFile = (file: string) => { try { const st = fs.statSync(file); return st.isFile() && st.size > 0; } catch { return false; } };

/** Can the CLI sandbox start for this user? Linux: a minimal bubblewrap run (the approved runner); macOS: Seatbelt is present. */
export async function sandboxStarts(): Promise<boolean> {
  if (process.platform === 'darwin') return fs.existsSync('/usr/bin/sandbox-exec');
  const r = await run('bwrap', ['--die-with-parent', '--unshare-all', '--share-net', '--ro-bind', '/', '/', 'true'], {timeout: 10_000}).catch(() => ({code: -1}));
  return r.code === 0;
}

/**
 * This host's admission facts for `model` (presence checks only: the sign-in file is never read). The sandbox is
 * started only when `checkSandbox` is set (packets, not dry runs).
 */
export async function hostAdmissionFacts(model: string, o: {checkSandbox?: boolean; probes?: Record<string, SubscriptionProbe>; now?: number} = {}): Promise<AdmissionFacts> {
  const cli = model.split(':')[0];
  const signIn = cli === 'claude' ? nonEmptyFile(claudeTokenFile()) : cli === 'codex' ? nonEmptyFile(codexAuthFile()) : true;
  const probes = o.probes ?? readProbes();
  const probe = isSubscriptionModel(model) && !!probes[model]?.pass && subscriptionAdmitted(model, o.now ?? Date.now(), probes);
  return {signIn, probe, ...(o.checkSandbox ? {sandbox: await sandboxStarts()} : {})};
}

type GatewayDeps = {
  /** Job-scoped gateway session (the worker's `modelSession(job)`); absent in direct (packet) mode. */
  session?: () => Promise<ModelSession>;
  chat?: (session: ModelSession, body: any, opts?: {timeoutMs?: number; signal?: AbortSignal}) => Promise<ChatResult>;
  structured?: (model: string, prompt: string, schema: any, opts?: {timeoutMs?: number; signal?: AbortSignal}) => Promise<{value: unknown; model?: string; tokens?: number}>;
  probes?: Record<string, SubscriptionProbe>;
  now?: () => number;
  /** Facts for the missing-step text when a subscription model is not admitted (defaults: probe from the probe file). */
  facts?: () => AdmissionFacts | Promise<AdmissionFacts>;
};

/** The production model: the explorer role through the sandboxed subscription CLI or the coordinator gateway. */
/** The plain-agent arm runs on synthetic (Class 0) lanes only (it refuses every other lane before any model call). */
const PLAIN_AGENT_ACCESS = {dataClass: 0 as const, class1Subscription: [] as readonly string[]};

export function gatewayPlainAgentModel(o: {model: string; job?: any} & GatewayDeps): PlainAgentModel {
  const model = o.model;
  const now = o.now ?? Date.now;
  const subscription = isSubscriptionModel(model);
  const session = o.session ?? (o.job ? () => modelSession(o.job) : undefined);
  const chatFn = o.chat ?? chat;
  const structuredFn = o.structured ?? ((m: string, p: string, s: any, opts?: {timeoutMs?: number; signal?: AbortSignal}) => subscriptionStructured(m, p, s, {access: PLAIN_AGENT_ACCESS, ...opts}));
  let gw: ModelSession | undefined;
  return {
    id: model,
    async admission(): Promise<PlainAgentAdmission> {
      if (subscription) {
        const ok = subscriptionAdmitted(model, now(), o.probes);
        if (ok) return {admitted: true, model, via: 'subscription', reason: 'admitted (approved CLI or a passing live probe in the window)'};
        const facts = await (o.facts?.() ?? hostAdmissionFacts(model, {probes: o.probes}));
        const steps = plainAgentMissingSteps(model, {...facts, probe: false});
        return {admitted: false, model, via: 'subscription', reason: `no passing live admission probe for ${model} in the last ${SUBSCRIPTION_PROBE_MAX_AGE_DAYS} days`, missing: steps.join('; ')};
      }
      if (!session) {
        return {admitted: false, model, via: 'gateway', reason: 'no job-scoped gateway session (direct mode has no coordinator job)',
          missing: `run the plain agent as a coordinator job, or set the explorer role to an admitted subscription model (${D29_EXPLORER_MODEL}, D-29) and pass its admission probe`};
      }
      return {admitted: true, model, via: 'gateway', reason: 'the coordinator admits and routes per call; an unavailable answer stops the run'};
    },
    async next(req: PlainAgentRequest, signal?: AbortSignal): Promise<PlainAgentModelAnswer> {
      const t0 = now();
      if (subscription) {
        try {
          // Text only: the subscription CLI runs tool-less in the sandbox; a screenshot is not passed to it.
          const r = await structuredFn(model, `${req.system}\n\n${req.user}`, req.schema, {timeoutMs: 90_000, signal});
          return {ok: true, raw: r.value, latencyMs: now() - t0, servedBy: r.model ?? model, ...(r.tokens ? {tokens: r.tokens} : {})};
        } catch (e: any) {
          if (signal?.aborted) throw e;
          const error = redactText(String(e?.message ?? e)).slice(0, 200);
          return {ok: false, unavailable: /no passing live probe|not signed in|quota|rate.?limit/i.test(error), error, latencyMs: now() - t0};
        }
      }
      try { gw ??= await session!(); } catch (e: any) {
        return {ok: false, unavailable: true, error: 'gateway session unavailable: ' + redactText(String(e?.message ?? e)).slice(0, 160), latencyMs: now() - t0};
      }
      const user = req.view.screenshot
        ? [{type: 'text', text: req.user}, {type: 'image_url', image_url: {url: req.view.screenshot}}]
        : req.user;
      const r = await chatFn(gw, {
        model: req.view.screenshot && model === 'tier:standard' ? 'tier:vision' : model, temperature: 0, max_tokens: 400,
        messages: [{role: 'system', content: req.system}, {role: 'user', content: user}],
        tools: [{type: 'function', function: {name: 'plain_agent_action', description: 'The next single action on this screen.', parameters: req.schema}}],
        tool_choice: {type: 'function', function: {name: 'plain_agent_action'}},
      }, {timeoutMs: 60_000, signal});
      if (!r.ok) return {ok: false, unavailable: r.unavailable, error: r.error, latencyMs: now() - t0};
      const tokens = Number(r.usage?.total_tokens ?? 0);
      const args = toolArgs(r.message, 'plain_agent_action');
      return {ok: true, raw: args ?? r.message?.content ?? '', latencyMs: now() - t0, servedBy: r.servedBy ?? model, ...(tokens > 0 ? {tokens} : {})};
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Scripted stand-in (tests and the gym arm). No network.
// ---------------------------------------------------------------------------------------------------------------

export type ScriptedAnswer = unknown | {unavailable: true; error?: string} | {error: string};
export type ScriptedPolicy = (view: PlainAgentView, call: number, rng: () => number) => unknown;

/**
 * A seeded policy shaped like a careful generic agent with only the screen to go on: fill an empty text field, tap a
 * control it has not tried on this screen yet, scroll once, then go back. It reports an `error-screen` when the
 * visible text reads like an error (if that family is allowed). It keeps its own memory, as a chat history would.
 */
export function plainAgentHeuristicPolicy(): ScriptedPolicy {
  const tried = new Map<string, Set<string>>();
  const scrolled = new Set<string>();
  const reported = new Set<string>();
  return (view, _call, rng) => {
    const screen = [...view.screenText.slice(0, 6), ...view.controls.map((c) => c.label || c.hint)].join('|');
    const seen = tried.get(screen) ?? new Set<string>();
    tried.set(screen, seen);
    const errorText = view.screenText.find((t) => /error|exception|failed|went wrong|stack trace/i.test(t));
    const report = errorText && view.reportFamilies.includes('error-screen') && !reported.has(screen)
      ? (reported.add(screen), {report_family: 'error-screen', report_note: 'The screen shows an error message.'}) : {report_family: 'none', report_note: ''};
    const answer = (a: Record<string, string>) => ({action: '', target: '', text: '', direction: '', ...report, ...a});
    if (view.keyboardShown && rng() < 0.5) return answer({action: 'hide-keyboard'});
    const fresh = view.controls.filter((c) => c.enabled && !seen.has(c.id + '|' + c.label + '|' + c.hint));
    const field = fresh.find((c) => c.kind === 'textField' && !c.value);
    const pick = field ?? fresh[Math.floor(rng() * fresh.length)];
    if (pick) {
      seen.add(pick.id + '|' + pick.label + '|' + pick.hint);
      return pick.kind === 'textField' ? answer({action: 'type', target: pick.id, text: rng() < 0.5 ? 'hello test' : '42'}) : answer({action: 'tap', target: pick.id});
    }
    if (!scrolled.has(screen)) { scrolled.add(screen); return answer({action: 'scroll', direction: 'down'}); }
    return answer({action: 'back'});
  };
}

/**
 * Scripted model. `answers` are returned in order (then `policy` takes over, or the last answer repeats); an answer of
 * `{unavailable: true}` or `{error}` is a failed call. `latencyMs` is the simulated think time per call.
 */
export function scriptedPlainAgentModel(o: {id?: string; answers?: ScriptedAnswer[]; policy?: ScriptedPolicy; seed?: number; latencyMs?: number; admitted?: boolean; missing?: string} = {}): PlainAgentModel & {calls: PlainAgentRequest[]} {
  const rng = mulberry32(deriveSeed(o.seed ?? 1, 'plain-agent-scripted'));
  const calls: PlainAgentRequest[] = [];
  const id = o.id ?? 'scripted:plain-agent';
  return {
    id, calls,
    async admission() {
      return o.admitted === false ? {admitted: false, model: id, via: 'scripted', reason: 'scripted: not admitted', missing: o.missing ?? 'scripted refusal'}
        : {admitted: true, model: id, via: 'scripted', reason: 'scripted stand-in (no network)'};
    },
    async next(req) {
      calls.push(req);
      const i = calls.length - 1;
      const latencyMs = o.latencyMs ?? 0;
      const a = o.answers && i < o.answers.length ? o.answers[i] : o.policy ? o.policy(req.view, i, rng) : o.answers?.at(-1);
      if (a && typeof a === 'object' && (a as any).unavailable === true) return {ok: false, unavailable: true, error: (a as any).error ?? 'no admitted model candidate', latencyMs};
      if (a && typeof a === 'object' && typeof (a as any).error === 'string' && !('action' in (a as any))) return {ok: false, unavailable: false, error: (a as any).error, latencyMs};
      return {ok: true, raw: a, latencyMs, servedBy: id};
    },
  };
}

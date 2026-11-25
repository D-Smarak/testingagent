import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {auditKnowledgeText, scoreCase, type GoldenCase} from '../../../../contracts/src/index.ts';
import {root} from '../../config.ts';
import {evidenceDir, logEvidence} from '../../runtime.ts';
import {chat, modelSession, toolArgs, type ModelSession} from '../../shared/model.ts';
import {redactText} from '../../shared/redact.ts';
import {UNTRUSTED_RULE, untrustedSnippet} from '../../shared/untrusted.ts';
import {buildAiExplorePrompt, countInvalidActionIds, EXPLORER_GUIDANCE, MOBILE_EXPLORE_AI_SCHEMA, resolveExplorerGuidance} from '../flutter/explore-ai.ts';
import type {EngineContext} from '../types.ts';

/**
 * M7 Harness² Probe executor (`prompt-tune`, policy class `model`, light lane). Offline only: no device, no target
 * traffic, no writes outside the job's evidence dir. Every model call is job-scoped, metered and free-only through the
 * coordinator gateway.
 *
 * Modes:
 *  - `golden-floor`: the frozen golden suite (sha256-verified, read-only) run with the candidate's tunable guidance block
 *    added to the system prompt. It is a NON-REGRESSION floor (the best free models already score 10/10), not a signal.
 *  - `corpus`: replay of recorded `mobile-explore` decision points. Scores valid-id rate, untried-pick rate, agreement
 *    with historically productive picks, and prompt/tokens per call.
 *  - `propose`: a free `tier:deep` model drafts up to 3 alternative guidance blocks from failure examples. Candidates are
 *    data, returned as evidence; nothing is written to source, targets/ or memory.
 * The locked prompt rules are constants in explore-ai.ts and are never part of a candidate.
 */
export const TUNE_LIMITS = {maxCases: 40, maxModels: 2, maxCallsPerJob: 120, proposeCandidates: 3};

const decisionPointSchema = z.object({
  trigger: z.string().max(40),
  route: z.string().max(200),
  stateHash: z.string().max(80).default(''),
  persona: z.string().max(40).default('default'),
  candidates: z.array(z.object({id: z.string().max(80), kind: z.string().max(40), label: z.string().max(120), tried: z.boolean()})).min(1).max(35),
  chosen: z.object({source: z.string().max(20), actionId: z.string().max(80).optional(), kind: z.string().max(40)}).optional(),
  outcome: z.object({changed: z.boolean(), newState: z.boolean(), newRoute: z.boolean()}).passthrough().optional(),
}).passthrough();
export type TuneDecisionPoint = z.infer<typeof decisionPointSchema>;

export const promptTuneInputSchema = z.object({
  mode: z.enum(['golden-floor', 'corpus', 'propose']),
  candidateId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/).default('baseline'),
  /** Tunable block only (`- ` lines). Empty = the current EXPLORER_GUIDANCE baseline. */
  guidance: z.string().max(900).optional(),
  models: z.array(z.string().max(120)).min(1).max(TUNE_LIMITS.maxModels).default(['tier:standard']),
  corpus: z.array(decisionPointSchema).max(TUNE_LIMITS.maxCases).default([]),
  /** For `propose`: failure examples (redacted decision points the baseline handled badly). */
  failures: z.array(decisionPointSchema).max(12).default([]),
});
export type PromptTuneInput = z.infer<typeof promptTuneInputSchema>;

function loadGoldenSuite() {
  const raw = fs.readFileSync(path.join(root, 'tests/golden/cases.json'));
  const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
  if (sha256 !== fs.readFileSync(path.join(root, 'tests/golden/cases.sha256'), 'utf8').trim()) throw Error('Golden suite changed; refusing (scores would not be comparable)');
  return {...JSON.parse(raw.toString()), sha256} as {version: number; cases: GoldenCase[]; sha256: string};
}

/** Guidance block actually applied (an invalid candidate silently becomes the baseline; reported as `guidanceAccepted`). */
export function appliedGuidance(guidance?: string) {
  const lines = resolveExplorerGuidance(guidance);
  return {lines, accepted: !guidance || lines !== EXPLORER_GUIDANCE};
}

type Send = typeof chat;

export async function goldenFloor(session: ModelSession, model: string, guidance: string | undefined, send: Send = chat, signal?: AbortSignal) {
  const suite = loadGoldenSuite();
  const g = appliedGuidance(guidance);
  const results: {id: string; pass: boolean; inconclusive?: boolean; error?: string; tokens?: number}[] = [];
  for (const c of suite.cases) {
    const tool = {type: 'function', function: {name: 'record_verdict', description: 'Record your answer.', parameters: {type: 'object', additionalProperties: false, required: Object.keys(c.fields),
      properties: Object.fromEntries(Object.entries(c.fields).map(([k, values]) => [k, {type: 'string', enum: values}]))}}};
    const r = await send(session, {model, max_tokens: 400, tools: [tool], tool_choice: {type: 'function', function: {name: 'record_verdict'}}, messages: [
      {role: 'system', content: 'You are a careful software quality engineer. Answer only with the record_verdict tool.\nStrategy guidance (applies to exploration work):\n' + g.lines.join('\n') + '\n' + UNTRUSTED_RULE},
      {role: 'user', content: `${c.task}\n\n${untrustedSnippet(c.input, 'golden-case', 4000)}`}]}, {timeoutMs: 90_000, signal});
    if (!r.ok) results.push({id: c.id, pass: false, inconclusive: r.unavailable, error: r.error.slice(0, 160)});
    else results.push({id: c.id, pass: scoreCase(c, toolArgs(r.message, 'record_verdict')), tokens: Number(r.usage?.total_tokens ?? 0) || undefined});
  }
  const conclusive = results.filter(r => !r.inconclusive);
  const complete = conclusive.length === suite.cases.length;
  return {model, suiteSha256: suite.sha256, guidanceAccepted: g.accepted, cases: results.length, complete, passed: results.filter(r => r.pass).length,
    score: complete ? Number((results.filter(r => r.pass).length / suite.cases.length).toFixed(2)) : null, results};
}

/** Score one model answer on one recorded decision point (deterministic, offline). */
export function gradeDecision(dp: TuneDecisionPoint, answer: any) {
  const ids = new Set(dp.candidates.map(c => c.id));
  const kind = String(answer?.kind ?? '');
  const picked = String(answer?.actionId ?? '').trim();
  const needsId = ['tap', 'double-tap', 'long-press', 'type'].includes(kind);
  const valid = !needsId || ids.has(picked);
  const untried = needsId && valid ? dp.candidates.find(c => c.id === picked)?.tried === false : null;
  const productiveHistory = dp.outcome ? dp.outcome.newState || dp.outcome.newRoute : undefined;
  const sameAsHistory = dp.chosen?.actionId && needsId ? dp.chosen.actionId === picked : null;
  // +1 repeating a productive historical pick, -1 repeating an unproductive one, 0 otherwise/unknown.
  const historyScore = sameAsHistory === null || productiveHistory === undefined ? 0 : sameAsHistory ? (productiveHistory ? 1 : -1) : 0;
  return {valid, untried, historyScore, invalidIds: countInvalidActionIds(answer, dp.candidates)};
}

export async function corpusProbe(session: ModelSession, model: string, guidance: string | undefined, corpus: TuneDecisionPoint[], send: Send = chat, signal?: AbortSignal) {
  const g = appliedGuidance(guidance);
  const rows: any[] = [];
  for (const dp of corpus) {
    const actions = dp.candidates.map((c, i) => ({id: c.id, controlKey: c.id, kind: c.kind, label: c.label, hint: '', identifier: '', obscured: false, focused: false, enabled: true,
      box: {x: 0, y: 0, w: 1, h: 1}, center: [0, 100 + i * 40] as [number, number]})) as any[];
    const tried = new Set(dp.candidates.filter(c => c.tried).map(c => c.id));
    const {system, user} = buildAiExplorePrompt({route: dp.route, stateId: dp.stateHash || 'state', imeShown: false, trigger: dp.trigger, goals: [], sampleInputs: [], seedLinks: [],
      actions, triedOnState: tried, graph: {routes: new Set([dp.route])} as any, recentTrace: [], hasAccountCreds: false, multiStep: false, persona: dp.persona as any,
      guidanceOverride: guidance});
    const r = await send(session, {model, max_tokens: 500, tools: [{type: 'function', function: {name: 'choose_mobile_action', description: 'Choose the next safe mobile UI action for exploration.', parameters: MOBILE_EXPLORE_AI_SCHEMA}}],
      tool_choice: {type: 'function', function: {name: 'choose_mobile_action'}}, messages: [{role: 'system', content: system}, {role: 'user', content: user}]}, {timeoutMs: 60_000, signal});
    if (!r.ok) {
      rows.push({route: dp.route, inconclusive: r.unavailable, error: r.error.slice(0, 160)});
      continue;
    }
    rows.push({route: dp.route, promptChars: system.length + user.length, tokens: Number(r.usage?.total_tokens ?? 0) || undefined, ...gradeDecision(dp, toolArgs(r.message, 'choose_mobile_action'))});
  }
  const ran = rows.filter(r => r.valid !== undefined);
  const mean = (xs: number[]) => (xs.length ? Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(3)) : null);
  return {model, guidanceAccepted: g.accepted, points: corpus.length, ran: ran.length, inconclusive: rows.length - ran.length,
    validRate: mean(ran.map(r => (r.valid ? 1 : 0))), untriedRate: mean(ran.filter(r => r.untried !== null).map(r => (r.untried ? 1 : 0))),
    historyScore: mean(ran.map(r => r.historyScore)), invalidIds: ran.reduce((n, r) => n + r.invalidIds, 0),
    meanPromptChars: mean(ran.map(r => r.promptChars)), meanTokens: mean(ran.filter(r => r.tokens).map(r => r.tokens)), rows};
}

const PROPOSE_TOOL = {type: 'function', function: {name: 'propose_guidance', description: 'Propose alternative exploration strategy guidance blocks.', parameters: {
  type: 'object', additionalProperties: false, required: ['candidates'], properties: {candidates: {type: 'array', minItems: 1, maxItems: TUNE_LIMITS.proposeCandidates, items: {
    type: 'object', additionalProperties: false, required: ['lines', 'rationale'], properties: {
      lines: {type: 'array', minItems: 1, maxItems: 5, items: {type: 'string', description: 'One strategy rule starting with "- ", at most 200 characters.'}},
      rationale: {type: 'string', description: 'Why this should reach more new screens, at most 300 characters.'}}}}}}}};

export async function proposeGuidance(session: ModelSession, failures: TuneDecisionPoint[], send: Send = chat, signal?: AbortSignal) {
  const r = await send(session, {model: 'tier:deep', max_tokens: 1200, tools: [PROPOSE_TOOL], tool_choice: {type: 'function', function: {name: 'propose_guidance'}}, messages: [
    {role: 'system', content: 'You improve the STRATEGY guidance of a mobile QA exploration planner. You may only write short prioritization rules for choosing among on-screen candidates. ' +
      'Never write rules about safety, credentials, passwords, test verdicts, output format, action ids or schemas: those are locked and handled elsewhere. ' + UNTRUSTED_RULE},
    {role: 'user', content: `Current guidance:\n${EXPLORER_GUIDANCE.join('\n')}\n\nDecision points where the current planner made a no-op or invalid pick (captured from the app under test):\n` +
      untrustedSnippet(JSON.stringify(failures.slice(0, 12).map(f => ({trigger: f.trigger, route: f.route, candidates: f.candidates.slice(0, 12), chosen: f.chosen, outcome: f.outcome}))), 'harness2:failures', 6000)}]},
  {timeoutMs: 120_000, signal});
  if (!r.ok) return {ok: false as const, error: r.error.slice(0, 200), candidates: []};
  const raw: any[] = toolArgs(r.message, 'propose_guidance')?.candidates ?? [];
  const candidates = raw.slice(0, TUNE_LIMITS.proposeCandidates).map((c, i) => {
    const text = (Array.isArray(c?.lines) ? c.lines : []).map((l: unknown) => redactText(String(l)).trim().slice(0, 200)).filter((l: string) => l.startsWith('- ')).join('\n');
    const issues = auditKnowledgeText(text, 900);
    const g = appliedGuidance(text);
    return {id: `p${i + 1}`, guidance: text, rationale: redactText(String(c?.rationale ?? '')).slice(0, 300), accepted: g.accepted && !issues.length, issues};
  });
  return {ok: true as const, servedBy: r.servedBy, candidates};
}

export async function promptTune(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const parsed = promptTuneInputSchema.safeParse(job.input ?? {});
  if (!parsed.success) return {status: 'blocked' as const, summary: 'Invalid prompt-tune input: ' + parsed.error.issues.slice(0, 2).map(i => i.path.join('.') + ' ' + i.message).join('; '), evidence: []};
  const input = parsed.data;
  const dir = evidenceDir(job.id);
  const session = await modelSession(job);
  ctx.guard?.assertValid();
  let report: any;
  if (input.mode === 'golden-floor') report = {mode: input.mode, candidateId: input.candidateId, results: [] as any[]};
  else if (input.mode === 'corpus') report = {mode: input.mode, candidateId: input.candidateId, results: [] as any[]};
  else report = {mode: input.mode, ...(await proposeGuidance(session, input.failures, chat, signal))};
  if (input.mode !== 'propose') {
    for (const model of input.models) {
      signal?.throwIfAborted();
      report.results.push(input.mode === 'golden-floor'
        ? await goldenFloor(session, model, input.guidance, chat, signal)
        : await corpusProbe(session, model, input.guidance, input.corpus.slice(0, TUNE_LIMITS.maxCases), chat, signal));
    }
  }
  const evidence = [await logEvidence(dir, 'prompt-tune.json', JSON.stringify(report, null, 2))];
  const anyResult = input.mode === 'propose' ? report.ok : report.results.some((r: any) => (r.complete ?? r.ran > 0));
  return {status: anyResult ? 'passed' as const : 'blocked' as const, summary: `prompt-tune ${input.mode} (${input.candidateId}) finished`, evidence, details: report};
}

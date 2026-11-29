import {
  fingerprintFromCandidate, fnv1a, resolveFromCache, stepIntentHash, type BranchConditionEntry, type LiveCandidate,
} from '../../../contracts/src/index.ts';
import {api} from '../runtime.ts';
import {candidateStateHash} from './anti-flake.ts';
import type {LocatorCacheClient} from './locator-cache.ts';
import {chat, jobModelSession, toolArgs} from './model.ts';
import {UNTRUSTED_RULE, untrustedLabel, untrustedSnippet} from './untrusted.ts';

/**
 * M9 bounded goal step (`aiAction: "<goal>"`). Per screen condition (route + on-screen state hash) the first run asks the
 * free-only model for at most `maxSteps` single actions and stores the resolved sequence as a `BranchConditionEntry`
 * (target fingerprints, not indices). Later runs on the same condition replay it deterministically (0 model calls).
 * It reports what it did; it never decides pass/fail — flows need an independent assertion/oracle after it.
 */
export type AiActionAct = {kind: 'tap' | 'type' | 'press' | 'scroll'; index?: number; text?: string; key?: string; direction?: 'up' | 'down'};
export type AiActionResult = {goal: string; replayed: boolean; actions: number; modelCalls: number; goalClaimedDone: boolean; conditionFingerprint: string; reason: string};

const NEXT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['reasoning', 'done', 'action'],
  properties: {
    reasoning: {type: 'string', maxLength: 400},
    done: {type: 'boolean'},
    action: {type: 'object', additionalProperties: false, required: ['kind'], properties: {
      kind: {type: 'string', enum: ['tap', 'type', 'press', 'scroll', 'none']}, index: {type: 'integer', minimum: 0}, text: {type: 'string', maxLength: 200},
      key: {type: 'string', enum: ['Enter', 'Back', 'Tab']}, direction: {type: 'string', enum: ['up', 'down']}}},
  },
};

export async function runAiAction(opts: {
  goal: string; maxSteps: number; client: LocatorCacheClient; job: any; signal?: AbortSignal; model?: string;
  observe: () => Promise<{candidates: LiveCandidate[]; viewport: {width: number; height: number}; route: string | null}>;
  act: (a: AiActionAct) => Promise<void>; settle: () => Promise<unknown>;
  /** Test seam. */
  nextAction?: (goal: string, candidates: LiveCandidate[], history: string[]) => Promise<{done: boolean; action: AiActionAct | null; reasoning: string} | undefined>;
}): Promise<AiActionResult> {
  const max = Math.max(1, Math.min(6, opts.maxSteps));
  const first = await opts.observe();
  const condition = fnv1a((first.route ?? '*') + '\n' + candidateStateHash(first.candidates));
  const hash = stepIntentHash('aiAction: ' + opts.goal, first.route ?? '*');
  const entry: any = await api('/api/v1/worker/locator/lookup', {jobId: opts.job.id, fence: opts.job.fence, surface: opts.client.surface, flowKey: opts.client.flowKey,
    branch: opts.client.branch, stepIntentHash: hash}, undefined, undefined, {timeoutMs: 5000}).then(r => r.entry, () => null);
  const known: BranchConditionEntry | undefined = (entry?.branchConditions ?? []).find((b: BranchConditionEntry) => b.conditionFingerprint === condition);
  if (known) {
    // Deterministic replay: each stored target is re-located by fingerprint (a drifted target stops the replay).
    let done = 0;
    for (const step of known.actionSequence) {
      const live = await opts.observe();
      let index: number | undefined;
      if (step.target) {
        const r = resolveFromCache({primary: step.target, weights: entry.weights, alternatives: []}, live.candidates, live.viewport);
        if (r.status !== 'hit' || r.index === null) return {goal: opts.goal, replayed: false, actions: done, modelCalls: 0, goalClaimedDone: false, conditionFingerprint: condition, reason: 'cached branch target drifted'};
        index = r.index;
      }
      await opts.act({kind: step.action as AiActionAct['kind'], index, text: step.text, key: step.key, direction: step.direction});
      await opts.settle();
      done++;
    }
    return {goal: opts.goal, replayed: true, actions: done, modelCalls: 0, goalClaimedDone: true, conditionFingerprint: condition, reason: 'replayed cached branch'};
  }
  const history: string[] = [];
  const sequence: BranchConditionEntry['actionSequence'] = [];
  let modelCalls = 0, claimedDone = false, viewport = first.viewport, live = first;
  const ask = opts.nextAction ?? (async (goal: string, candidates: LiveCandidate[], hist: string[]) => {
    const session = await jobModelSession(opts.job);
    const lines = candidates.slice(0, 60).map(c => `[${c.index}] ${untrustedLabel(c.role, 20)} "${untrustedLabel(c.text || c.label, 80)}"${c.editable ? ' editable' : ''}${c.enabled === false ? ' disabled' : ''}`).join('\n');
    const r = await chat(session, {model: opts.model ?? 'tier:light', temperature: 0, messages: [
      {role: 'system', content: 'You operate one app screen toward a goal, one action at a time. ' + UNTRUSTED_RULE + ' Set done=true (action kind none) when the goal is reached or impossible. Never type credentials.'},
      {role: 'user', content: `Goal: ${untrustedSnippet(goal, 'goal', 300)}\nDone so far: ${hist.join(' | ') || 'nothing'}\nCandidates:\n${untrustedSnippet(lines, 'ui-candidates', 6000)}`},
    ], tools: [{type: 'function', function: {name: 'next_action', description: 'Next single action', parameters: NEXT_SCHEMA}}], tool_choice: {type: 'function', function: {name: 'next_action'}}},
    {timeoutMs: 60_000, signal: opts.signal});
    if (!r.ok) return undefined;
    const a = toolArgs(r.message, 'next_action');
    if (a && typeof a.reasoning === 'string') a.reasoning = a.reasoning.slice(0, 400);
    if (!a || typeof a.done !== 'boolean') return undefined;
    return {done: a.done, reasoning: String(a.reasoning ?? ''), action: a.action?.kind && a.action.kind !== 'none' ? a.action : null};
  });
  for (let i = 0; i < max; i++) {
    const next = await ask(opts.goal, live.candidates, history);
    modelCalls++;
    if (!next) return {goal: opts.goal, replayed: false, actions: sequence.length, modelCalls, goalClaimedDone: false, conditionFingerprint: condition, reason: 'model unavailable'};
    if (next.done || !next.action) {
      claimedDone = next.done;
      break;
    }
    const a = next.action;
    const target = typeof a.index === 'number' ? live.candidates.find(c => c.index === a.index) : undefined;
    if ((a.kind === 'tap' || a.kind === 'type') && !target) return {goal: opts.goal, replayed: false, actions: sequence.length, modelCalls, goalClaimedDone: false, conditionFingerprint: condition, reason: 'model chose an unknown candidate'};
    await opts.act(a);
    await opts.settle();
    sequence.push({action: a.kind, ...(target ? {target: fingerprintFromCandidate(target, viewport)} : {}), ...(a.text ? {text: a.text.slice(0, 200)} : {}),
      ...(a.key ? {key: a.key} : {}), ...(a.direction ? {direction: a.direction} : {})});
    history.push(`${a.kind}${target ? ' "' + untrustedLabel(target.text || target.label, 40) + '"' : ''}`);
    live = await opts.observe();
    viewport = live.viewport;
  }
  if (claimedDone && sequence.length) {
    const branchConditions = [...(entry?.branchConditions ?? []).filter((b: BranchConditionEntry) => b.conditionFingerprint !== condition),
      {conditionFingerprint: condition, description: `route ${first.route ?? '*'}`, actionSequence: sequence}].slice(-8);
    const anchor = first.candidates[0];
    await opts.client.record(hash, {outcome: entry ? 'heal' : 'store', intent: ('aiAction: ' + opts.goal).slice(0, 300), routePattern: first.route ?? '*',
      primary: anchor ? fingerprintFromCandidate(anchor, first.viewport) : {text: '', role: '', label: '', hint: '', identifier: '', rectNorm: [0, 0, 0, 0], neighborhoodHash: '', ancestorRoles: []},
      weights: entry?.weights ?? {text: 0.35, role: 0.1, label: 0.25, identifier: 0.1, position: 0.1, neighborhood: 0.1}, alternatives: [], branchConditions});
  }
  return {goal: opts.goal, replayed: false, actions: sequence.length, modelCalls, goalClaimedDone: claimedDone, conditionFingerprint: condition,
    reason: claimedDone ? 'model reported the goal reached (not a verdict: assert independently)' : `stopped after ${sequence.length} action(s)`};
}

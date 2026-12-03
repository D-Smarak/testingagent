/**
 * W10 X7.4 — the `plain-agent` gym arm (bar I4 at Tier S): the plain-agent loop (`engines/flutter/plain-agent.ts`)
 * with a scripted model, on the same gym driver, slot budget, sign-in recipe and check registry as `full-stack`, so the
 * comparison pipeline (oracle scoring, league rows, `experiment-stats` intervals) is exercised end to end with no
 * network. A scripted model is a stand-in: gym numbers for this arm test the pipeline, not a real model. The live arm
 * runs on the fixture through packet P7 with the admitted explorer model.
 *
 * Equal budget: the same `maxSteps` and device minutes as the other arms; the model's simulated think time is charged to
 * the device clock (`PLAIN_AGENT_GYM_LATENCY_MS` per call), as wall-clock latency is on a phone; at most one model call
 * per step.
 */
import {scriptedPlainAgentModel, plainAgentHeuristicPolicy} from '../engines/flutter/plain-agent-model.ts';
import {runPlainAgent, type PlainAgentModel} from '../engines/flutter/plain-agent.ts';
import {registerArm, type ArmContext, type GymArm} from './arms.ts';
import type {LoopOptions, LoopResult} from './gym-explore.ts';
import type {GymSymptom} from './shape-model.ts';
import {gymW10Plugins} from './w10-arms.ts';
import {W10_DEFAULT_LEVELS} from '../engines/flutter/explore-w10.ts';

export const PLAIN_AGENT_ARM = 'plain-agent';
/** Simulated model latency per call on the gym (an assumption: a small hosted model answering in about 2 s). */
export const PLAIN_AGENT_GYM_LATENCY_MS = 2000;
/** The gym oracle's symptom vocabulary: what the agent may report. */
export const GYM_REPORT_FAMILIES: readonly GymSymptom[] = ['crash', 'error-screen', 'api-5xx', 'stuck-spinner'];

export type PlainAgentArmOptions = {
  name?: string;
  /** Model per run (fresh per run); default: the seeded heuristic scripted model. */
  model?: (ctx: ArmContext) => PlainAgentModel;
  latencyMs?: number;
  /** Model calls per run, as a multiple of the slot's `maxSteps` (default 1). */
  callsPerStep?: number;
  reference?: boolean;
};

/** Adapt the plain-agent loop to the gym's loop contract (same driver, checks, budget and sign-in recipe). */
export function plainAgentLoop(o: PlainAgentArmOptions = {}) {
  return async (plugins: Parameters<NonNullable<GymArm['runLoop']>>[0], opts: LoopOptions, ctx: ArmContext): Promise<LoopResult> => {
    const latency = o.latencyMs ?? PLAIN_AGENT_GYM_LATENCY_MS;
    const model = o.model?.(ctx) ?? scriptedPlainAgentModel({seed: ctx.seed, latencyMs: latency, policy: plainAgentHeuristicPolicy()});
    const r = await runPlainAgent(plugins.driver, {
      lane: 'fixture', model, seed: opts.seed, maxSteps: opts.maxSteps, budgetMs: opts.budgetMs, maxModelCalls: Math.max(1, Math.round(opts.maxSteps * (o.callsPerStep ?? 1))),
      checks: plugins.checks, reportFamilies: GYM_REPORT_FAMILIES, bootstrap: opts.bootstrap, creds: opts.creds, denyPattern: opts.denyPattern,
      chargeModelLatency: opts.idle, signal: opts.signal, keepTrace: opts.keepTrace,
    });
    return {
      steps: r.steps, bootstrapSteps: r.bootstrapSteps, startedAtMs: r.startedAtMs, endedAtMs: r.endedAtMs, elapsedMs: r.elapsedMs, routes: r.routes, states: r.states,
      findings: r.findings, reward: 0, relaunches: r.relaunches, leftApp: r.leftApp, noChange: r.noChange, apiOps: r.apiOps, stopReason: r.stopReason,
      ...(r.trace ? {trace: r.trace} : {}), plainAgent: r.plainAgent,
    };
  };
}

export function plainAgentArm(o: PlainAgentArmOptions = {}): GymArm {
  return {
    name: o.name ?? PLAIN_AGENT_ARM, profile: 'w10', mechanism: 'plain agent', ...(o.reference ? {reference: true} : {}),
    description: 'Plain agent (I4): a model picks each action from the visible text and controls; no route log, map, ranker, reward or passes. Same checks as full-stack. Gym: scripted model.',
    // Only the check registry is used: the same families full-stack registers on the gym.
    plugins: (ctx) => ({checks: gymW10Plugins({levels: W10_DEFAULT_LEVELS}, ctx).plugins.checks}),
    runLoop: plainAgentLoop(o),
  };
}

let registered = false;
/** Register the `plain-agent` arm in the league registry (idempotent). */
export function registerPlainAgentArm(): GymArm {
  const arm = plainAgentArm();
  if (!registered) { registerArm(arm, {replace: true}); registered = true; }
  return arm;
}
registerPlainAgentArm();

import {z} from 'zod';
import {sessionStepSchema} from './session.ts';

/**
 * M9 Phase 9D Clean-Room Reproducer Gate (contract). An exploration candidate graduates to a confirmed incident only if
 * a fresh, isolated, 0-model replay of its shrunk steps reproduces the SAME deterministic signal. Unreproduced
 * candidates are kept as `flake_telemetry` (`unreproducible`) with their trace, never dropped. Locked by Harness².
 */
export const reproSignalSchema = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('http-status'), method: z.string().max(10), path: z.string().max(300), status: z.number().int().min(100).max(599)}).strict(),
  z.object({kind: z.literal('http-5xx'), path: z.string().max(300).optional()}).strict(),
  z.object({kind: z.literal('raw-error-text'), pattern: z.string().min(3).max(200)}).strict(),
  z.object({kind: z.literal('console-error'), pattern: z.string().min(3).max(200)}).strict(),
  z.object({kind: z.literal('step-failure'), stepIndex: z.number().int().min(0).max(200)}).strict(),
  z.object({kind: z.literal('flutter-error'), pattern: z.string().max(200).optional()}).strict(),
  z.object({kind: z.literal('crash')}).strict(),
]);
export type ReproSignal = z.infer<typeof reproSignalSchema>;

export const reproCandidateSchema = z.object({
  id: z.string().max(120),
  surface: z.enum(['web', 'mobile', 'api']),
  defectClass: z.string().max(80),
  route: z.string().max(240).optional(),
  probeKey: z.string().max(300),
  summary: z.string().max(400),
  steps: z.array(sessionStepSchema).max(40).default([]),
  /** Mobile: the shrunk Maestro-subset YAML exported by mobile-explore. */
  replayYaml: z.string().max(64_000).optional(),
  signal: reproSignalSchema,
  /** API candidates observed as a declared account: the replay acts as the same role (token via the credential broker). */
  auth: z.object({role: z.enum(['userA', 'userB', 'admin', 'creator'])}).strict().optional(),
}).strict();
export type ReproCandidate = z.infer<typeof reproCandidateSchema>;

export type ReproObservation = {http: {method: string; path: string; status: number}[]; texts: string[]; consoleErrors: string[]; failedStepIndex: number | null;
  flutterErrors?: string[]; crashed?: boolean};

/** Does a clean-room observation reproduce the candidate's own signal? (Pure; the precision-critical decision.) */
export function signalReproduced(signal: ReproSignal, o: ReproObservation): boolean {
  const pathMatch = (want: string, got: string) => want === got || (want.includes('{') && new RegExp('^' + want.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{[^}]+\\?\}/g, '[^/]+') + '$').test(got));
  switch (signal.kind) {
    case 'http-status': return o.http.some(h => h.status === signal.status && h.method.toUpperCase() === signal.method.toUpperCase() && pathMatch(signal.path, h.path));
    case 'http-5xx': return o.http.some(h => h.status >= 500 && (!signal.path || pathMatch(signal.path, h.path)));
    case 'raw-error-text': return o.texts.some(t => t.includes(signal.pattern));
    case 'console-error': return o.consoleErrors.some(t => t.includes(signal.pattern));
    case 'step-failure': return o.failedStepIndex === signal.stepIndex;
    case 'flutter-error': return (o.flutterErrors ?? []).some(t => !signal.pattern || t.includes(signal.pattern));
    case 'crash': return o.crashed === true;
  }
}

export type GateVerdict = {candidateId: string; reproduced: boolean; attempts: number; reproducedAttempts: number; modelCalls: number; reason: string};

/** Confirm only when the signal reproduced in every clean attempt (default 2/2) with zero model calls. */
export function gateVerdict(candidateId: string, attempts: {reproduced: boolean; modelCalls: number; error?: string}[], required = attempts.length): GateVerdict {
  const ok = attempts.filter(a => a.reproduced).length;
  const modelCalls = attempts.reduce((t, a) => t + a.modelCalls, 0);
  const reproduced = attempts.length > 0 && ok >= required && modelCalls === 0;
  return {candidateId, reproduced, attempts: attempts.length, reproducedAttempts: ok, modelCalls,
    reason: reproduced ? `reproduced ${ok}/${attempts.length} clean attempts, 0 model calls` : modelCalls ? 'replay needed a model call (not deterministic)' :
      `reproduced ${ok}/${attempts.length}${attempts.find(a => a.error) ? '; ' + attempts.find(a => a.error)!.error : ''}`};
}

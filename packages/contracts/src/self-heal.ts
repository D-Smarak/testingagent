import {z} from 'zod';
import {ownIssueKind, type OwnIssueKind} from './own-issues.ts';

/**
 * Self-healing: who caused a job that did not pass, and what TestingAgent may do about it without a person.
 * Pure rules and limits. The coordinator applies them (services/self-heal.ts), so no worker or script can exceed them.
 */
export const selfHealSettingsSchema = z.strictObject({
  /** Start a stopped test environment with its reviewed script, and repeat a job that could not begin. */
  recover: z.boolean().default(true),
  /** `propose` keeps a proven fix of TestingAgent on a local branch; `apply` also puts it in use on this machine. */
  repair: z.enum(['off', 'propose', 'apply']).default('off'),
});
export type SelfHealSettings = z.infer<typeof selfHealSettingsSchema>;
/** Settings that cannot be read switch everything off. */
export function selfHealSettings(value: unknown): SelfHealSettings {
  const r = selfHealSettingsSchema.safeParse(value ?? {});
  return r.success ? r.data : {recover: false, repair: 'off'};
}

/** Fixed in the code on purpose: a setting, a job or a model cannot raise them. */
export const HEAL_LIMITS = {
  /** Waiting times before a job that could not begin is tried again; their number is the limit per job. */
  retryDelaysSeconds: [20, 60, 180],
  recoveriesPerEnvironmentPerHour: 3,
  repairsPerIssue: 2,
  repairsPerDay: 4,
  modelCallsPerRepair: 4,
  /** Tries that had to wait for the model plan, per day, so that an exhausted plan is not asked for ever. */
  postponedPerDay: 24,
} as const;

export type FailureOwner = 'agent' | 'app' | 'environment' | 'unsure';
export type HealAction = 'retry' | 'repair' | 'person' | 'none';
export type FailureVerdict = {owner: FailureOwner; kind: OwnIssueKind | 'finding' | 'engine-error'; action: HealAction; reason: string};

const ENVIRONMENT: readonly OwnIssueKind[] = ['target-unavailable', 'device-unavailable', 'host-disk-low', 'lease-expired', 'worker-lost', 'evidence-upload'];

/** Nothing of the job ran, so repeating it cannot hide a finding or do something twice. */
export const neverBegan = (details: Record<string, any> | null | undefined) => details?.targetDown === true || details?.fixtureFailed === true;

/** Undefined for a job that passed, was cancelled or has not ended. */
export function classifyFailure(status: string | undefined, result: {status?: string; summary?: unknown; details?: Record<string, any> | null; assertions?: unknown} | null | undefined): FailureVerdict | undefined {
  if (status === 'failed') {
    const findings = Array.isArray(result?.assertions) && result.assertions.some((a: any) => a?.status === 'failed');
    // An error in the middle of a run can come from either side: a person decides, nothing is repaired on a guess.
    if (result?.details?.exception === true && !findings)
      return {owner: 'unsure', kind: 'engine-error', action: 'person', reason: 'The test stopped with an error that can come from the app or from TestingAgent'};
    return {owner: 'app', kind: 'finding', action: 'none', reason: 'The test ran and its checks failed: a finding about the app, left as it is'};
  }
  if (status === 'blocked' && neverBegan(result?.details))
    return {owner: 'environment', kind: 'target-unavailable', action: 'retry', reason: 'The test environment was not ready, so nothing was tested'};
  const kind = ownIssueKind(status, result);
  if (!kind) return undefined;
  if (ENVIRONMENT.includes(kind)) return {owner: 'environment', kind, action: 'person', reason: 'The machine, a device or the storage got in the way'};
  if (kind === 'engine-exception') return {owner: 'agent', kind, action: 'repair', reason: 'A fault in the code of TestingAgent'};
  return {owner: 'agent', kind, action: 'person', reason: 'TestingAgent did not finish its own work; it does not repair this kind by itself'};
}

/** Seconds until the next try of a job that could not begin, or undefined when its tries are used up. */
export const nextRetryDelay = (earlierRetries: number): number | undefined => HEAL_LIMITS.retryDelaysSeconds[earlierRetries];

/** Why this repair may not start, or undefined. */
export function repairRefusal(s: {settings: SelfHealSettings; kind: string; state: string; repairsOfIssue: number; repairsToday: number; postponedToday?: number; active: number}): string | undefined {
  if (s.settings.repair === 'off') return 'Repairs are switched off (self-heal settings)';
  if (s.kind !== 'engine-exception') return `TestingAgent does not repair a ${s.kind} by itself`;
  if (s.state === 'fixed') return 'This issue is already fixed';
  if (s.active) return 'Another repair is running';
  if (s.repairsOfIssue >= HEAL_LIMITS.repairsPerIssue) return `Tried ${s.repairsOfIssue} times already; a person has to look at it`;
  if (s.repairsToday >= HEAL_LIMITS.repairsPerDay) return `${s.repairsToday} repairs in the last 24 hours; the limit is reached`;
  if ((s.postponedToday ?? 0) >= HEAL_LIMITS.postponedPerDay) return 'The model plan was at its limit all day';
  return undefined;
}

export const repairOutcomeSchema = z.strictObject({
  /** `postponed`: the model plan's limit was reached before there was an answer; not counted as a try. */
  state: z.enum(['done', 'failed', 'postponed']),
  modelCalls: z.number().int().min(0).max(100),
  detail: z.string().max(2000),
  /** The commit of the proven fix. */
  commit: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  applied: z.boolean().default(false),
}).refine(v => v.state !== 'done' || !!v.commit, {message: 'A finished repair names its commit', path: ['commit']});

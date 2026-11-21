import {z} from 'zod';

/**
 * Logical model tiers. Callers ask for a tier (`model: "tier:standard"`) or a configured role model;
 * the coordinator owns the ordered candidate pool and the failover between candidates.
 *  light    – triage, titles, summaries, simple explorer steps
 *  standard – bounded web/mobile exploration, routine evidence checks
 *  deep     – cross-repo diagnosis, Pi source repair, complex diff review
 *  vision   – screenshot / layout critique
 */
export const MODEL_TIERS = ['light', 'standard', 'deep', 'vision'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
export const modelTierSchema = z.enum(MODEL_TIERS);

/** Capabilities every candidate of a tier must have. Forced tool calls are how verdicts are structured. */
export const TIER_REQUIREMENTS: Record<ModelTier, {tools: boolean; toolChoice: boolean; image: boolean}> = {
  light: {tools: true, toolChoice: true, image: false},
  standard: {tools: true, toolChoice: true, image: false},
  deep: {tools: true, toolChoice: true, image: false},
  vision: {tools: true, toolChoice: true, image: true},
};

/** Phase 1 roles map onto tiers so existing callers (Pi, explorer, review) keep working unchanged. */
export const ROLE_TIER: Record<string, ModelTier> = {
  triage: 'light',
  explorer: 'standard',
  verification: 'standard',
  coding: 'deep',
  escalation: 'deep',
  vision: 'vision',
};

/**
 * Owner-approved subscription reviewer (2026-11-21): `codex:<model>` runs a role through the owner's local Codex
 * CLI sign-in instead of the metered OpenRouter gateway. It is not pay-per-token and never part of a tier pool.
 * Only the roles listed here may use one; the worker runs it inside a bubblewrap sandbox (see repair/codex-review.ts).
 */
export const SUBSCRIPTION_MODEL = /^codex:[a-z0-9][a-z0-9.-]{0,63}$/;
export const SUBSCRIPTION_ROLES: readonly string[] = ['verification'];
export const isSubscriptionModel = (id: unknown) => typeof id === 'string' && SUBSCRIPTION_MODEL.test(id);

/** Provider-side routers pick models opaquely; they are never admissible as candidates (Reject list #7). */
export const ROUTER_MODEL = /^openrouter\/|(^|\/)auto(:|$)/i;

const modelId = z.string().regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i).refine(id => !ROUTER_MODEL.test(id), 'Auto routers are not admissible');

export const modelTiersSchema = z.object({
  tiers: z.object({
    light: z.array(modelId).max(8).default([]),
    standard: z.array(modelId).max(8).default([]),
    deep: z.array(modelId).max(8).default([]),
    vision: z.array(modelId).max(8).default([]),
  }),
  /** How long a candidate that answered 429/502/503/504 or timed out is skipped. */
  cooldownSeconds: z.number().int().min(30).max(3600).default(600),
  /** A failover candidate must have passed a live structured-verdict probe within this window. */
  probeMaxAgeDays: z.number().int().min(1).max(60).default(14),
});
export type ModelTiers = z.infer<typeof modelTiersSchema>;

export const modelProbeSchema = z.object({
  model: z.string(),
  probedAt: z.string(),
  pass: z.boolean(),
  zeroPrice: z.boolean(),
  tools: z.boolean(),
  toolChoice: z.boolean(),
  image: z.boolean(),
  structuredVerdict: z.boolean(),
  imageVerdict: z.boolean().optional(),
  latencyMs: z.number().optional(),
  error: z.string().max(400).optional(),
});
export type ModelProbe = z.infer<typeof modelProbeSchema>;

/** Statuses that mean "this candidate is temporarily unavailable": cool it down and try the next one. */
export const FAILOVER_STATUSES = new Set([429, 502, 503, 504]);

/**
 * The tier whose pool backs a requested model: explicit pool membership first (light → vision), then the
 * fixed ROLE_TIER priority. Deterministic even though settings JSON does not preserve key order.
 */
export function tierOf(roles: Record<string, string>, tiers: ModelTiers['tiers'], model: string): ModelTier | undefined {
  const pooled = MODEL_TIERS.find(tier => tiers[tier].includes(model));
  if (pooled) return pooled;
  for (const role of Object.keys(ROLE_TIER)) if (roles[role] === model) return ROLE_TIER[role];
}

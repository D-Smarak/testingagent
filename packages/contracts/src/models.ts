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
 * Subscription CLIs: `<cli>:<model>` runs a role through the owner's local CLI sign-in instead of the metered
 * gateway. They are not pay-per-token and never part of a tier pool. The worker runs each one tool-less inside a
 * bubblewrap sandbox with a cleared environment (repair/codex-review.ts). Codex was owner-approved on 2026-11-21
 * (verification) and 2026-11-22 (exploration); the official Claude Code CLI is admitted only after a
 * passing live probe (subscription sign-in, exact structured answer, injection ignored) within the probe window.
 */
// The Gemini CLI was removed 2026-11-23: Google's sign-in is not offered for the owner's individual account, and its
// API-key mode would only duplicate the attested AI Studio free tier that the gateway already uses.
export const SUBSCRIPTION_CLIS = ['codex', 'claude'] as const;
export type SubscriptionCli = (typeof SUBSCRIPTION_CLIS)[number];
export const SUBSCRIPTION_MODEL = /^(codex|claude):[a-z0-9][a-z0-9.-]{0,63}$/;
export const SUBSCRIPTION_ROLES: readonly string[] = ['verification', 'explorer'];
export const PROBE_REQUIRED_CLIS: readonly SubscriptionCli[] = ['claude'];
export const SUBSCRIPTION_PROBE_MAX_AGE_DAYS = 14;
export const isSubscriptionModel = (id: unknown) => typeof id === 'string' && SUBSCRIPTION_MODEL.test(id);

/**
 * Class 1 (live data, CONTRACTS.md §6). The gateway refuses every free pool for a Class 1 job; only DeepSeek is
 * eligible there (prepared, disabled until task C11). Subscription CLIs are refused by default. Owner decision D-30
 * (2026-11-29) lets the owner approve exact subscription model ids of the CLIs listed here for Class 1, through the
 * admin-only setting `models.class1Subscription` (default empty = refuse). Owner decision D-41 (2026-12-06) adds Codex:
 * "All runs, incl. staging" (Codex may serve staging runs too), under the same exact-id approval.
 */
export const CLASS1_SUBSCRIPTION_CLIS: readonly SubscriptionCli[] = ['claude', 'codex'];
export const CLASS1_GATEWAY_PROVIDERS: readonly ModelProvider[] = ['deepseek'];
export const CLASS1_SUBSCRIPTION_SETTING = 'class1Subscription';
export const class1SubscriptionSchema = z.array(z.string().regex(SUBSCRIPTION_MODEL, 'Expected an exact <cli>:<model> subscription id'))
  .max(8)
  .refine(ids => new Set(ids).size === ids.length, 'Duplicate subscription id')
  .refine(ids => ids.every(id => CLASS1_SUBSCRIPTION_CLIS.includes(id.split(':')[0] as SubscriptionCli)),
    `Only these subscription CLIs can be approved for Class 1: ${CLASS1_SUBSCRIPTION_CLIS.join(', ')}`);
/** The owner-approved Class 1 subscription ids from the `models` setting; anything malformed counts as none. */
export function class1SubscriptionList(models: unknown): string[] {
  const raw = models && typeof models === 'object' ? (models as Record<string, unknown>)[CLASS1_SUBSCRIPTION_SETTING] : undefined;
  const parsed = class1SubscriptionSchema.safeParse(raw ?? []);
  return parsed.success ? parsed.data : [];
}
export type ModelAccessDecision = {allowed: true} | {allowed: false; code: string; reason: string};
/** May a job of `dataClass` use the subscription CLI model `model`? Class 0: yes. Class 1: only an owner-approved id. */
export function subscriptionAllowedForClass(model: string, dataClass: 0 | 1, class1Subscription: readonly string[] = []): ModelAccessDecision {
  if (!isSubscriptionModel(model)) return {allowed: false, code: 'not-a-subscription-model', reason: 'Not a subscription CLI model id'};
  if (dataClass !== 1) return {allowed: true};
  const cli = model.split(':')[0] as SubscriptionCli;
  if (!CLASS1_SUBSCRIPTION_CLIS.includes(cli))
    return {allowed: false, code: 'class1-subscription-cli-refused', reason: `A Class 1 (live data) job never uses the ${cli} subscription CLI`};
  if (!class1Subscription.includes(model))
    return {allowed: false, code: 'class1-subscription-not-approved', reason: `${model} is not owner-approved for Class 1 (settings models.${CLASS1_SUBSCRIPTION_SETTING})`};
  return {allowed: true};
}

/** Provider-side routers pick models opaquely; they are never admissible as candidates (Reject list #7). */
export const ROUTER_MODEL = /^openrouter\/|(^|\/)auto(:|$)/i;

/**
 * Model providers. The id prefix selects the provider: `aistudio/<model>` is Google AI Studio (OpenAI-compatible
 * endpoint, free tier); every other id is an OpenRouter catalog id. Pools, roles and tiers stay provider-agnostic.
 */
export const MODEL_PROVIDERS = ['openrouter', 'aistudio', 'explabs', 'deepseek'] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];
const PREFIX: Partial<Record<ModelProvider, string>> = {aistudio: 'aistudio/', explabs: 'explabs/', deepseek: 'deepseek-api/'};
export const providerOf = (model: string): ModelProvider => (Object.entries(PREFIX).find(([, p]) => model.startsWith(p!))?.[0] as ModelProvider | undefined) ?? 'openrouter';
/** The provider's own model name (prefix removed). */
export const providerModelName = (model: string) => model.slice((PREFIX[providerOf(model)] ?? '').length);
/** AI Studio models that can be served on the free tier. Paid-only families (pro, ultra) are never admissible under free-only. */
export const AISTUDIO_PAID_ONLY = /(^|[-/])(pro|ultra)([-.]|$)/i;

/**
 * Owner-declared provider settings (`modelProviders`). A non-OpenRouter provider is unusable under free-only unless
 * the owner declared `billing: 'free-tier'` and a live attestation (a paid-only model refused with a free-tier
 * 429) passed within `attestationMaxAgeHours`. Capabilities are pinned per model and verified by live probes.
 */
const providerBaseUrlSchema = z.url().refine(raw => {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname));
  } catch {
    return false;
  }
}, 'Provider baseUrl must use https:// (or loopback http:// for local tests)');

export const modelProvidersSchema = z.object({
  aistudio: z.object({
    enabled: z.boolean().default(false),
    billing: z.enum(['free-tier', 'unknown']).default('unknown'),
    baseUrl: providerBaseUrlSchema.default('https://generativelanguage.googleapis.com/v1beta/openai'),
    /** A paid-only model used to prove the key has no billing (it must answer 429 with a free-tier quota). */
    attestationModel: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/).refine(m => AISTUDIO_PAID_ONLY.test(m), 'The attestation model must be a paid-only (pro/ultra) model').default('gemini-3.1-pro-preview'),
    attestationMaxAgeHours: z.number().int().min(1).max(168).default(24),
    attestation: z.object({at: z.string(), freeTier: z.boolean(), detail: z.string().max(300)}).optional(),
    models: z.record(z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/), z.object({tools: z.boolean(), toolChoice: z.boolean(), image: z.boolean()})).default({}),
  }).default({enabled: false, billing: 'unknown', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', attestationModel: 'gemini-3.1-pro-preview', attestationMaxAgeHours: 24, models: {}}),
  explabs: z.object({
    enabled: z.boolean().default(false),
    billing: z.enum(['free-tier', 'unknown']).default('unknown'),
    baseUrl: providerBaseUrlSchema.default('https://api.experientiallabs.ai/v1'),
    /** Models explicitly approved by the owner as part of the daily included free allowance ($0 credit balance). */
    allowedFreeModels: z.array(z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,80}$/i)).max(30).default([]),
    models: z.record(z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,80}$/i), z.object({tools: z.boolean(), toolChoice: z.boolean(), image: z.boolean()})).default({}),
  }).default({enabled: false, billing: 'unknown', baseUrl: 'https://api.experientiallabs.ai/v1', allowedFreeModels: [], models: {}}),
});
export type ModelProviders = z.infer<typeof modelProvidersSchema>;

/**
 * Paid direct providers (A5, prepared but inactive). They are never used under free-only. Paid calls also require
 * owner-declared spend caps and, while `requireZdrForPaid`, an owner-declared zero-data-retention contract.
 * DeepSeek's public API is not zero-data-retention, so it is registered with `zdr: false` and refused.
 */
export const paidProviderSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.url(),
  zdr: z.boolean().default(false),
  /** USD per token, as published by the provider; required for budget reservations. */
  models: z.record(z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/), z.object({prompt: z.number().min(0), completion: z.number().min(0), tools: z.boolean(), image: z.boolean()})).default({}),
});
export const paidProvidersSchema = z.object({
  deepseek: paidProviderSchema.default({enabled: false, baseUrl: 'https://api.deepseek.com', zdr: false, models: {}}),
});

const modelId = z.string().regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:/-]*$/i).refine(id => !ROUTER_MODEL.test(id), 'Auto routers are not admissible');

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
  /** Newly pooled candidates also need a complete frozen golden-suite score at or above this value (existing members are grandfathered). */
  minBenchmarkScore: z.number().min(0).max(1).default(0.7),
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

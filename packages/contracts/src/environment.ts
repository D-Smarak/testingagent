import {z} from 'zod';

/**
 * Environment kinds (lanes, docs/fleet/CONTRACTS.md §3). `qa` (task C3) is a synthetic clone of staging on a
 * loopback origin: data class 0 and the `local` engine policy, except that source engines are limited to builds.
 */
export const environmentKindSchema = z.enum(['local', 'qa', 'staging', 'production']);
export type EnvironmentKind = z.infer<typeof environmentKindSchema>;

/** Kinds whose origin must be a loopback host and whose data is synthetic (the `local`-like lanes). */
export const LOOPBACK_KINDS: readonly EnvironmentKind[] = ['local', 'qa'];
export const isLoopbackKind = (kind: unknown): boolean => LOOPBACK_KINDS.includes(kind as EnvironmentKind);

/**
 * Model data classes (CONTRACTS.md §6): 0 = synthetic, 1 = live (real tester data). The class comes from the
 * environment kind, never from a job's own claim; an environment may declare itself stricter (1), never looser.
 */
export const dataClassSchema = z.union([z.literal(0), z.literal(1)]);
export type DataClass = z.infer<typeof dataClassSchema>;
export const KIND_DATA_CLASS: Readonly<Record<EnvironmentKind, DataClass>> = {local: 0, qa: 0, staging: 1, production: 1};
/** The class of an environment kind (unknown kinds fail closed to 1), raised by a stricter declaration. */
export function dataClassOf(kind: unknown, declared?: unknown): DataClass {
  const base: DataClass = (KIND_DATA_CLASS as Record<string, DataClass>)[String(kind)] ?? 1;
  return declared === 1 ? 1 : base;
}
/**
 * The stricter of several classes (inheritance: a job built from Class 1 evidence is Class 1). `undefined`/`null`
 * mean "no evidence"; any other value that is not exactly 0 fails closed to 1.
 */
export const maxDataClass = (...classes: unknown[]): DataClass => (classes.some(c => c !== 0 && c !== undefined && c !== null) ? 1 : 0);

/** OpenBao reference; the value is resolved by the coordinator only for an authorized job. */
export const credentialRefSchema = z.string().regex(/^bao:testingagent\/targets\/[a-z0-9][a-z0-9/_-]{0,200}$/);
/**
 * Account roles of an environment. `staging-live` (W11, D-36) uses the six TestingAgent test accounts by role name,
 * two per kind: plain user, host (streamer) and seller; their credentials are resolved at runtime, never written here.
 */
export const accountRoleSchema = z.enum(['userA', 'userB', 'admin', 'creator', 'bruteforce', 'user1', 'user2', 'host1', 'host2', 'seller1', 'seller2']);

export const safetyPolicySchema = z.object({
  allowMutatingHttp: z.boolean().default(false),
  allowFuzz: z.boolean().default(false),
  allowRace: z.boolean().default(false),
  allowLoad: z.boolean().default(false),
  allowFaultInjection: z.boolean().default(false),
  allowClearState: z.boolean().default(false),
  allowedRepairPolicies: z.array(z.enum(['report', 'branch', 'integrate'])).default(['report']),
  maxRequestsPerMinute: z.number().int().min(1).max(600).default(120),
  requireCanaryAccounts: z.boolean().default(false),
});
export type SafetyPolicy = z.infer<typeof safetyPolicySchema>;

/** Non-overridable production ceiling (Phase B). Phase A additionally disables production execution. */
export const PRODUCTION_CEILING = {
  allowMutatingHttp: false,
  allowFuzz: false,
  allowRace: false,
  allowLoad: false,
  allowFaultInjection: false,
  allowClearState: false,
  allowedRepairPolicies: ['report', 'branch'] as const,
  maxRequestsPerMinute: 60,
  requireCanaryAccounts: true,
};

const logSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('container'),
    engine: z.enum(['auto', 'podman', 'docker']).default('auto'),
    helper: z.literal('ta-staging-logs').optional(),
    socket: z.string().optional(),
    containers: z.array(z.string().regex(/^[a-zA-Z0-9_.-]+$/)).min(1),
    pathMappings: z.array(z.object({container: z.string(), repo: z.string(), path: z.string()})).default([]),
  }),
  z.object({kind: z.literal('http-readonly'), url: z.url(), tokenRef: credentialRefSchema}),
  z.object({kind: z.literal('none')}),
]);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost') || /^127(?:\.\d{1,3}){3}$/.test(host);
}

export const environmentSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
    kind: environmentKindSchema,
    origin: z.url(),
    /** Optional stricter data class (CONTRACTS.md §6). `staging` and `production` are always 1 and cannot declare 0. */
    dataClass: dataClassSchema.optional(),
    tls: z.object({allowSelfSigned: z.boolean().default(false), pinnedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional()}).default({allowSelfSigned: false}),
    correlation: z
      .object({header: z.literal('X-TestingAgent-Run').default('X-TestingAgent-Run'), traceparent: z.boolean().default(true), canaryHeader: z.boolean().default(false)})
      .default({header: 'X-TestingAgent-Run', traceparent: true, canaryHeader: false}),
    logs: logSourceSchema.default({kind: 'none'}),
    accounts: z.partialRecord(accountRoleSchema, credentialRefSchema).default({}),
    /**
     * External hosts this environment's builds must never call (e.g. the production domain from a local build).
     * Matches the host itself and its subdomains. A blocked request to one is reported as an env-leak.
     */
    forbiddenExternalHosts: z.array(z.string().regex(/^[a-z0-9.-]+$/i)).max(20).default([]),
    /** Origin-relative health check the scheduler probes before enqueueing (target down ⇒ breaker, not product incidents). */
    healthPath: z.string().startsWith('/').max(200).optional(),
    /**
     * M9 clean-room reproducer hooks. `resetHttp`: an origin-relative reset endpoint of a local fixture (loopback only).
     * `restore`: a reviewed script under targets/ plus snapshot name; it runs ONLY for a job holding the exclusive
     * `fixture:<project>:<environment>` lease, because a restore rewrites shared stack state.
     */
    fixtures: z.object({
      resetHttp: z.object({method: z.enum(['POST', 'PUT']).default('POST'), path: z.string().startsWith('/').max(200)}).strict().optional(),
      restore: z.object({script: z.string().regex(/^targets\/[A-Za-z0-9_./-]+\.py$/), snapshot: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)}).strict().optional(),
    }).strict().optional(),
    /**
     * Fleet site whose host runs this environment's containers (the `site` a worker reports). Jobs that read its
     * container logs (`logs.kind: container`) or restore its fixtures lease only to a worker of this site (C2).
     * Omitted: no site pinning (a standalone install, or an environment every worker host can reach).
     */
    hostSite: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
    /** Other declared secrets (e.g. the Flutter .env overlay) a job in this environment may resolve. */
    extraCredentialRefs: z.array(credentialRefSchema).default([]),
    safety: safetyPolicySchema.default(safetyPolicySchema.parse({})),
  })
  .superRefine((env, ctx) => {
    const url = new URL(env.origin);
    if (!['http:', 'https:'].includes(url.protocol)) ctx.addIssue({code: 'custom', message: 'Environment origin must be http or https', path: ['origin']});
    if (env.kind === 'local' && !isLoopbackHost(url.hostname))
      ctx.addIssue({code: 'custom', message: 'A local environment origin must be a loopback host', path: ['origin']});
    if (env.kind === 'qa' && !isLoopbackHost(url.hostname))
      ctx.addIssue({code: 'custom', message: 'A qa environment origin must be a loopback host', path: ['origin']});
    if (env.dataClass !== undefined && env.dataClass < KIND_DATA_CLASS[env.kind])
      ctx.addIssue({code: 'custom', message: `A ${env.kind} environment is data class ${KIND_DATA_CLASS[env.kind]}; it cannot declare a lower class`, path: ['dataClass']});
    if (env.kind !== 'local' && env.tls.allowSelfSigned && !env.tls.pinnedSha256)
      ctx.addIssue({code: 'custom', message: 'Self-signed TLS outside local requires a pinned certificate', path: ['tls']});
    if (env.kind === 'production') {
      if (url.protocol !== 'https:') ctx.addIssue({code: 'custom', message: 'Production origin must use https', path: ['origin']});
      if (env.tls.allowSelfSigned) ctx.addIssue({code: 'custom', message: 'Production cannot allow self-signed TLS', path: ['tls']});
      const s = env.safety;
      for (const key of ['allowMutatingHttp', 'allowFuzz', 'allowRace', 'allowLoad', 'allowFaultInjection', 'allowClearState'] as const)
        if (s[key]) ctx.addIssue({code: 'custom', message: `Production cannot enable ${key}`, path: ['safety', key]});
      if (s.allowedRepairPolicies.includes('integrate'))
        ctx.addIssue({code: 'custom', message: 'Production cannot allow the integrate repair policy', path: ['safety', 'allowedRepairPolicies']});
      if (s.maxRequestsPerMinute > PRODUCTION_CEILING.maxRequestsPerMinute)
        ctx.addIssue({code: 'custom', message: 'Production request rate exceeds the ceiling', path: ['safety', 'maxRequestsPerMinute']});
      if (!s.requireCanaryAccounts) ctx.addIssue({code: 'custom', message: 'Production requires canary accounts', path: ['safety', 'requireCanaryAccounts']});
    }
  });
export type EnvironmentConfig = z.infer<typeof environmentSchema>;

/** Phase 1 projects have no environments; they behave as an implicit local environment. */
export const LEGACY_LOCAL_ENVIRONMENT = {kind: 'local' as const, safety: safetyPolicySchema.parse({allowedRepairPolicies: ['report', 'branch', 'integrate'], allowClearState: true})};

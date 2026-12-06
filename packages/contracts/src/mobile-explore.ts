import {z} from 'zod';
import {PERMISSION_GROUPS} from './android.ts';
import {campaignSlotInputSchema} from './campaigns.ts';
import {featureBriefSchema} from './feature-inventory.ts';
import {severitySchema} from './incident.ts';
import {monotonicStatusRuleSchema} from './temporal-invariants.ts';

/**
 * Mobile exploration contracts (M2). App-agnostic: every target-specific auth bootstrap, deep link,
 * exploration goal, or independent oracle rule lives in the project manifest (`targets/<app>/project.json`).
 */
export const MOBILE_EXPLORE_STRATEGIES = ['rule', 'fast-check', 'ai'] as const;
export type MobileExploreStrategy = (typeof MOBILE_EXPLORE_STRATEGIES)[number];
export const mobileExploreStrategySchema = z.enum(MOBILE_EXPLORE_STRATEGIES);

export const MOBILE_EXPLORE_PERSONAS = ['default', 'first-time-user', 'unicode-a11y', 'impatient-buyer', 'edge-input'] as const;
export type MobileExplorePersona = (typeof MOBILE_EXPLORE_PERSONAS)[number];
export const mobileExplorePersonaSchema = z.enum(MOBILE_EXPLORE_PERSONAS);

/**
 * W10 X0.1: explorer profiles. `m9-baseline` (default) is the frozen arm: no world-graph persistence, no reward,
 * rule order, exact-centre taps. `w10` turns on the plug-ins the W10 tracks register through `explore-driver.ts`.
 */
export const EXPLORER_PROFILES = ['m9-baseline', 'w10'] as const;
export type ExplorerProfile = (typeof EXPLORER_PROFILES)[number];
export const explorerProfileSchema = z.enum(EXPLORER_PROFILES);
export const DEFAULT_EXPLORER_PROFILE: ExplorerProfile = 'm9-baseline';

export const MOBILE_FAULT_PROFILES =['none', 'slow-3g', 'http-500', 'timeout'] as const;
export type MobileFaultProfile = (typeof MOBILE_FAULT_PROFILES)[number];
export const mobileFaultProfileSchema = z.enum(MOBILE_FAULT_PROFILES);

/** M6: Declarative UI-vs-Backend reconciliation check for 3-way check-and-balance missions. */
export const uiApiReconcileRuleSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
  role: z.string().default('userA'),
  /** Backend GET endpoint queried right after the mission completes on device. */
  apiPath: z.string().startsWith('/'),
  /** Dot-path into backend JSON response (e.g. 'data.item_count' or 'summary.total'). */
  apiJsonPath: z.string().min(1).max(160),
  /** Regex with capture group 1 extracting the displayed value from live screen semantics/text. */
  uiExtractRegex: z.string().min(1).max(200),
  /** Route pattern where the UI value must be read (or current route if omitted). */
  uiRoutePattern: z.string().startsWith('/').max(160).optional(),
  comparator: z.enum(['exact', 'numeric-eq', 'contains', 'non-empty']).default('numeric-eq'),
  tolerance: z.number().min(0).max(1).default(0.01),
  severity: severitySchema.default('P1'),
  title: z.string().min(4).max(180),
  brdCitation: z.string().max(240).optional(),
});
export type UiApiReconcileRule = z.infer<typeof uiApiReconcileRuleSchema>;

/** M6: Declarative goal-driven mission spec for multi-step UI/UX & check-and-balance verification. */
export const mobileMissionSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
  name: z.string().min(3).max(120),
  goal: z.string().min(8).max(360),
  role: z.string().default('userA'),
  persona: mobileExplorePersonaSchema.default('default'),
  maxSteps: z.number().int().min(4).max(40).default(16),
  /** Route pattern or label predicate indicating the mission reached its target milestone. */
  successRoutePattern: z.string().startsWith('/').max(160).optional(),
  successLabelsAny: z.array(z.string().min(1).max(120)).max(10).default([]),
  /** 3-way check-and-balance: verify UI displayed values against live backend state. */
  reconcileChecks: z.array(uiApiReconcileRuleSchema).max(8).default([]),
  /** Verify optimistic UI changes survive refresh or cold app restart (`am force-stop` + relaunch). */
  persistenceCheck: z.enum(['none', 'pull-to-refresh', 'cold-relaunch']).default('none'),
  /** Labels expected to still be present after persistenceCheck. */
  expectPersistedLabels: z.array(z.string().min(1).max(120)).max(6).default([]),
  /** Optional starting seed route/hint (e.g., '/ecom-home') or search query. */
  entryRoute: z.string().startsWith('/').max(160).optional(),
  brdCitation: z.string().max(240).optional(),
});
export type MobileMission = z.infer<typeof mobileMissionSchema>;

/** M6: Screenshot capture metadata persisted by `mobile-explore` so `ux-review` maps live Android shots accurately. */
export const capturedScreenSchema = z.object({
  artifactName: z.string().min(4).max(180),
  route: z.string().min(1).max(200),
  stateId: z.string().max(220).optional(),
  deviceProfile: z.string().min(1).max(80),
  imeShown: z.boolean().default(false),
  displayMode: z.string().max(60).optional(),
});
export type CapturedScreen = z.infer<typeof capturedScreenSchema>;

const permissionStateMap = z.record(z.string(), z.enum(['allow', 'deny'])).superRefine((map, ctx) => {
  for (const key of Object.keys(map)) {
    if (!Object.hasOwn(PERMISSION_GROUPS, key)) ctx.addIssue({code: 'custom', path: [key], message: `Unknown permission group ${key}`});
  }
});

/** Declarative step for optional pre-exploration auth/onboarding bootstrap (supports {{email}}/{{password}}/{{phone}}). */
export const mobileBootstrapStepSchema = z.discriminatedUnion('kind', [
  z.strictObject({kind: z.literal('tap'), text: z.string().min(1).max(160), optional: z.boolean().default(false), waitMs: z.number().int().min(0).max(10000).default(800)}),
  // `index` + `whenVisible` (W11): a sign-in form whose fields carry no label at all (a Flutter build read through
  // uiautomator). When no field matches `field`, the step types into the index-th text field of the screen, and only
  // while a control whose label is exactly `whenVisible` (e.g. the form's "Sign In" button) is on that screen.
  z.strictObject({kind: z.literal('type'), field: z.string().min(1).max(160).optional(), text: z.string().min(1).max(200), waitMs: z.number().int().min(0).max(10000).default(500),
    index: z.number().int().min(0).max(5).optional(), whenVisible: z.string().min(1).max(160).optional()})
    .refine(s => s.index === undefined || Boolean(s.whenVisible), {message: 'A type step with `index` needs `whenVisible` (the control that proves this is the sign-in form)', path: ['whenVisible']}),
  z.strictObject({kind: z.literal('scroll'), direction: z.enum(['DOWN', 'UP']).default('DOWN'), waitMs: z.number().int().min(0).max(10000).default(500)}),
  z.strictObject({kind: z.literal('hideKeyboard'), waitMs: z.number().int().min(0).max(10000).default(400)}),
  z.strictObject({kind: z.literal('pressBack'), waitMs: z.number().int().min(0).max(10000).default(500)}),
  z.strictObject({kind: z.literal('waitRoute'), route: z.string().min(1).max(160), timeoutMs: z.number().int().min(500).max(30000).default(12000)}),
]);
export type MobileBootstrapStep = z.infer<typeof mobileBootstrapStepSchema>;

/** Declarative independent oracle specs executed against backend APIs, Mailpit, or live Flutter semantics. */
export const mobileOracleSpecSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('vat-discount-check'),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
    role: z.string().default('userA'),
    searchPath: z.string().startsWith('/'),
    searchQueryParam: z.string().default('q'),
    addToCartPath: z.string().startsWith('/'),
    cartSummaryPath: z.string().startsWith('/'),
    removeItemPathTemplate: z.string().startsWith('/').optional(),
    clearCartPath: z.string().startsWith('/').optional(),
    vatRate: z.number().min(0).max(1).default(0.13),
    cases: z.array(z.strictObject({
      label: z.string().min(1).max(120),
      productName: z.string().min(1).max(160),
      originalPrice: z.number().positive(),
      discountedPrice: z.number().positive(),
      vendorVatRegistered: z.boolean(),
    })).min(1).max(8),
    brdCitation: z.string().max(240).optional(),
  }),
  z.strictObject({
    kind: z.literal('stock-zero-check'),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
    role: z.string().default('userA'),
    searchPath: z.string().startsWith('/'),
    searchQueryParam: z.string().default('q'),
    addToCartPath: z.string().startsWith('/'),
    productName: z.string().min(1).max(160),
    brdCitation: z.string().max(240).optional(),
  }),
  z.strictObject({
    kind: z.literal('api-state-check'),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
    role: z.string().default('userA'),
    method: z.enum(['GET', 'POST']).default('GET'),
    path: z.string().startsWith('/'),
    expectStatus: z.array(z.number().int().min(100).max(599)).default([200]),
    expectPath: z.string().max(120).optional(),
    expectValue: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    severity: severitySchema.default('P2'),
    brdCitation: z.string().max(240).optional(),
  }),
  z.strictObject({
    kind: z.literal('ui-route-check'),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
    routePattern: z.string().min(1).max(160),
    requireLabels: z.array(z.string().min(1).max(120)).default([]),
    forbidLabels: z.array(z.string().min(1).max(120)).default([]),
    ambiguous: z.boolean().default(false),
    defectClass: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/).default('brd-ui-gap'),
    severity: severitySchema.default('P2'),
    title: z.string().min(4).max(180),
    brdCitation: z.string().max(240).optional(),
  }),
  z.strictObject({
    kind: z.literal('mailpit-check'),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
    routePattern: z.string().min(1).max(160),
    role: z.string().default('userA'),
    subjectContains: z.string().max(120).optional(),
    expectMinMessages: z.number().int().min(1).max(5).default(1),
    brdCitation: z.string().max(240).optional(),
  }),
]);
export type MobileOracleSpec = z.infer<typeof mobileOracleSpecSchema>;

/** Manifest-level configuration on a `flutter` target for `mobile-explore`. */
export const flutterExplorerConfigSchema = z.object({
  enabled: z.boolean().default(false),
  maxSteps: z.number().int().min(5).max(300).default(60),
  maxMinutes: z.number().min(0.5).max(30).default(6),
  denyActionPattern: z.string().default('delete|remove|logout|sign out|log out|deactivate|permanently|uninstall|pay now|sign in with apple|sign in with google|sign in with facebook'),
  authRole: z.string().default('userA'),
  authSteps: z.array(mobileBootstrapStepSchema).max(30).default([]),
  seedLinks: z.array(z.string().min(3).max(240)).max(20).default([]),
  goals: z.array(z.string().min(4).max(240)).max(12).default([]),
  sampleInputs: z.array(z.string().min(1).max(120)).max(20).default([]),
  /** Declared number of router constructors in the app, used for TA_ROUTE coverage denominator. */
  routeCatalogCount: z.number().int().min(1).max(5000).optional(),
  /** Loopback Mailpit URL for independent OTP/reset email delivery verification. */
  mailpitUrl: z.url().optional(),
  /** Default package-scoped runtime permissions applied after clearState and before launch. */
  permissions: permissionStateMap.optional(),
  /** Default seeded path parameters for full-catalog router sweeps (e.g. `{id: "41"}`). */
  routeParamSeeds: z.record(z.string(), z.string().max(120)).optional(),
  /** Declarative pre-auth route prefixes so post-auth verification stays app-agnostic. */
  authRoutePrefixes: z.array(z.string().startsWith('/').max(80)).max(20).optional(),
  /** Optional relative path (under targets/) to a human-readable target Markdown memory file for AI exploration. */
  memoryFile: z.string().max(200).optional(),
  /** Optional locale/domain edge inputs for deterministic fuzzing (keeps core worker app-agnostic). */
  edgeInputs: z.array(z.string().min(1).max(120)).max(30).optional(),
  oracles: z.array(mobileOracleSpecSchema).max(25).default([]),
  /** M6: Declarative goal-driven missions for check-and-balance flow exploration. */
  missions: z.array(mobileMissionSchema).max(20).default([]),
  /** M8: Declarative Bombadil-style monotonic status progression rules checked across trace transitions. */
  monotonicRules: z.array(monotonicStatusRuleSchema).max(16).default([]),
  /**
   * C6: re-rank rule-policy fallback actions with the persistent reward learner (`explore-learn.ts`). Off by default.
   * `'tiered'` (opt-in, P3): overrides stay inside the rule pick's priority tier and keys carry no label text.
   */
  learning: z.union([z.boolean(), z.literal('tiered')]).default(false),
  /** W10 X0.1: explorer profile (`m9-baseline` when absent). A job's `explorerProfile` input overrides it. */
  profile: explorerProfileSchema.optional(),
  /**
   * W11 Y1.2: return by recipe (`w10` profile only; `m9-baseline` ignores it). When the rule walker stalls (no new state for
   * `stallSteps` steps, default 15) or would relaunch, it heads for the frontier cell with the most untried actions by
   * replaying that cell's recipe from a clean relaunch (no model call), else (with a nav graph) for the nearest opener of an
   * unreached route. `true` = the defaults. Off by default.
   */
  returnByRecipe: z.union([z.boolean(), z.object({
    stallSteps: z.number().int().min(1).max(200).default(15),
    maxReturns: z.number().int().min(1).max(500).default(40),
  })]).default(false),
  /**
   * W11 exploration memory (`w10` profile only; `m9-baseline` ignores it): load what earlier runs on the same app learned
   * and merge this run in at the end (`explore-memory.ts`). Enabled by default for coordinator jobs. Set to `false` to opt out.
   */
  carryOver: z.boolean().optional(),
  /** W10 X7: ranking levels the `w10` profile turns on (default: every level the I2 measurement kept). Ignored by `m9-baseline`. */
  rankLevels: z.array(z.enum(['L0', 'L1', 'L2', 'L3', 'L4'])).max(5).optional(),
  /** W10 X6/X7: human input model of the `w10` profile (default fast mode, `careful` persona). Ignored by `m9-baseline`. */
  human: z.object({
    mode: z.enum(['fast', 'human']).default('fast'),
    persona: z.enum(['careful', 'hurried', 'elderly', 'power-user', 'one-thumb']).default('careful'),
  }).optional(),
  /**
   * W10 X6.4: realism catalogue cases fired from inside the explore loop (`explore-realism.ts`). `m9-baseline` never
   * runs them; `w10` runs them only when this opts in (absent = `off`). `rate` is the chance per loop decision that an
   * applicable case fires (at most once per case and route); `seed` defaults to the run seed. The catalogue's safety
   * gate still decides per device and lane (synthetic lanes only; no real Home or app-switch on a physical phone).
   */
  realism: z.object({
    cases: z.union([z.enum(['off', 'all']), z.array(z.string().regex(/^RC\d{2}$/)).min(1).max(28)]).default('off'),
    rate: z.number().min(0).max(1).default(0.15),
    seed: z.number().int().optional(),
    maxFirings: z.number().int().min(1).max(200).default(12),
  }).optional(),
});
export type FlutterExplorerConfig = z.infer<typeof flutterExplorerConfigSchema>;

/**
 * D-43: one W10 bar arm's explorer overrides for a single job (the W10 bar runner in `scripts/x10/`), merged over the target's
 * explorer config. Only the knobs the W10 bars compare (learner, ranking levels, human model, realism, memory carry-over)
 * plus a learner store tag, so each learning arm keeps its own store (`learn/<target>-<tag>[-tiered]-android.json`).
 * Every lane rule still applies (the realism catalogue's gate refuses non-synthetic lanes).
 */
export const w10ArmOverrideSchema = flutterExplorerConfigSchema.pick({learning: true, rankLevels: true, human: true, realism: true, carryOver: true}).partial().extend({
  learnerStore: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
}).strict();
export type W10ArmOverride = z.infer<typeof w10ArmOverrideSchema>;

/** Job input schema for the `mobile-explore` engine. */
export const mobileExploreInputSchema = z.object({
  buildJobId: z.string().regex(/^[a-f0-9-]{36}$/),
  buildSha256: z.string().regex(/^[a-f0-9]{64}$/),
  strategy: mobileExploreStrategySchema.default('rule'),
  /** W10 X0.1: per-job explorer profile (A/B arms); falls back to the target's `explorer.profile`, then `m9-baseline`. */
  explorerProfile: explorerProfileSchema.optional(),
  /** Optional exploration persona brief (inspired by mobile-agent-testers). */
  persona: mobileExplorePersonaSchema.default('default'),
  maxSteps: z.number().int().min(1).max(300).optional(),
  maxMinutes: z.number().min(0.5).max(30).optional(),
  seed: z.number().int().default(20261123),
  clearState: z.boolean().default(true),
  authenticate: z.boolean().default(true),
  authRole: z.string().max(40).optional(),
  model: z.string().max(120).optional(),
  aiStallThreshold: z.number().int().min(1).max(20).default(3),
  aiEveryNewRoute: z.boolean().default(true),
  maxModelCalls: z.number().int().min(0).max(60).default(18),
  shrinkOnFailure: z.boolean().default(true),
  runOracles: z.boolean().default(true),
  permissions: permissionStateMap.optional(),
  goals: z.array(z.string().min(4).max(240)).max(12).optional(),
  /** Owner-authored knowledge items (glossary, rules, navigation), composed and audited by the coordinator at job creation. */
  teamKnowledge: z.string().max(2000).optional(),
  /** Optional API target id for matching correlated requests against live OpenAPI operations. */
  apiTargetId: z.string().max(80).optional(),
  /** M9: `batched` = one `stepSnapshot` RPC per observation + read-only foreground TTL; `legacy` = M8 serial calls (A/B arm). */
  observeMode: z.enum(['batched', 'legacy']).default('batched'),
  /** M9: ADB transport for this run (`subprocess` M8 default, `socket` = ADB server smart socket; A/B arm). */
  adbTransport: z.enum(['subprocess', 'socket']).optional(),
  /** M2/M3: run an unauthenticated pre-pass before auth bootstrap to reach sign-up/phone/age/OTP screens. */
  unauthPrePassSteps: z.number().int().min(0).max(40).default(0),
  /** M2/M5: after interactive exploration, programmatically sweep every registered router path via FlutterBridge. */
  sweepAllRoutes: z.boolean().default(false),
  /** M2: allow AI planner to return 1-3 step mini-plans per model call. */
  aiMultiStep: z.boolean().default(true),
  /** M3: also export quarantined Flutter `integration_test` Dart replay code with `meetsGuideline` + `watchPerformance`. */
  exportDartTest: z.boolean().default(true),
  /** M3: seeded parameter map used when sweeping parameterized routes (e.g. `{id: "41", username: "ta_user_b"}`). */
  routeParamSeeds: z.record(z.string(), z.string().max(120)).optional(),
  /** Hermes closed-loop reflection: persist distilled secret-free route quirks into `cfg.memoryFile` after run. */
  updateMemory: z.boolean().default(true),
  /** M6: automatically chain a bounded `ux-review` job over captured Android screenshots when the model breaker is closed. */
  autoUxReview: z.boolean().default(false),
  /** M6: run selected goal-driven missions (from target `explorer.missions`) with 3-way UI↔API↔persistence checks. */
  missionIds: z.array(z.string().max(60)).max(10).optional(),
  /** M6: revisit top clean screens at 1.3x text scale and dark mode via app-scoped bridge overrides. */
  adaptabilityPass: z.boolean().default(false),
  /** M6: opt-in local Toxiproxy degraded-network UX pass (`slow-3g`, `http-500`, `timeout`). */
  faultProfile: mobileFaultProfileSchema.default('none'),
  /** Per-session/project secrets attached at job creation: names and kinds only (values resolve on the worker, never reach a model). */
  sessionSecrets: z.array(z.object({id: z.string().uuid(), name: z.string().min(1).max(60), kind: z.enum(['password', 'api-key', 'token', 'otp', 'other'])})).max(10).optional(),
  /** X2.5/X5.5: a campaign slot's frontier part (start route, region fence, seeded flag); absent outside campaigns. */
  campaign: campaignSlotInputSchema.optional(),
  /** D-43: a W10 bar arm's explorer overrides for this job only (see `w10ArmOverrideSchema`). */
  w10Arm: w10ArmOverrideSchema.optional(),
  /**
   * D-42 item 7: a two-user prompt run's peer, the other test account. Messaging and calling reach only this account
   * (`peer-guard.ts`); on staging the worker checks that it is a test account of the environment, not the signed-in one.
   */
  peer: z.strictObject({role: z.string().regex(/^[a-z][a-zA-Z0-9]{0,23}$/), username: z.string().regex(/^[a-z0-9_]{3,40}$/)}).optional(),
  /** D-42 item 2: the dashboard prompt run this job belongs to (links the jobs of one run). */
  promptRun: z.strictObject({id: z.string().uuid(), role: z.string().max(40), roles: z.array(z.string().max(40)).max(4), areas: z.array(z.string().max(60)).max(12).default([]), text: z.string().max(500),
    /** D-42 device slots: the run's parts start side by side (the lease waits for every part's device). */
    together: z.boolean().optional()}).optional(),
  /**
   * D-43: the product feature catalogue's brief for this job (`buildFeatureBrief`): active features in scope with
   * behaviour and keywords (goal steering, coverage, finding wording) and the inactive-by-design ones (never steered to,
   * findings on them not filed). Absent without a catalogue on the coordinator host.
   */
  featureBrief: featureBriefSchema.optional(),
});
export type MobileExploreInput = z.infer<typeof mobileExploreInputSchema>;

/** Plain-English Owner Decision Card emitted when behavior is ambiguous or silent in locked rules. */
export const ownerDecisionCardSchema = z.strictObject({
  id: z.string().min(4).max(80),
  title: z.string().min(6).max(180),
  screen: z.strictObject({route: z.string().max(200), stateId: z.string().max(220)}),
  summary: z.string().min(10).max(800),
  minimalSteps: z.array(z.string().min(1).max(240)).min(1).max(20),
  screenshotRef: z.string().max(180).optional(),
  apiObservation: z.strictObject({
    method: z.string().max(12),
    path: z.string().max(300),
    status: z.number().int().min(0).max(599),
    durationMs: z.number().nonnegative().optional(),
  }).optional(),
  brdCitation: z.string().min(3).max(260),
  choices: z.array(z.strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
    label: z.string().min(3).max(160),
    effect: z.enum(['file-bug', 'accept-rule', 'defer']),
  })).min(2).max(3),
});
export type OwnerDecisionCard = z.infer<typeof ownerDecisionCardSchema>;

/** M3: Structured quarantined test artifact persisted for 3/3 verification and owner promotion. */
export const quarantinedTestPayloadSchema = z.object({
  testKey: z.string().min(3).max(160),
  name: z.string().min(3).max(180),
  kind: z.enum(['journey', 'defect-repro', 'integration-test']),
  format: z.enum(['maestro-yaml', 'flutter-dart']),
  deviceProfile: z.string().max(80).default('any'),
  requiresAuth: z.boolean().default(false),
  stepsCount: z.number().int().min(0).max(500).default(0),
  originalSteps: z.number().int().min(0).max(2000).optional(),
  shrinkTrials: z.number().int().min(0).max(500).optional(),
  content: z.string().min(10).max(200_000),
});
export type QuarantinedTestPayload = z.infer<typeof quarantinedTestPayloadSchema>;

/** M5: Unified catalog coverage item (Flutter route, live OpenAPI op, or Web route). */
export const catalogCoverageItemSchema = z.object({
  catalogKind: z.enum(['flutter-route', 'api-op', 'web-route']),
  itemKey: z.string().min(1).max(320),
  status: z.enum(['uncovered', 'clean', 'error', 'redirected', 'requires-extra', '2xx', '4xx', '5xx', 'skipped']),
  source: z.string().max(60).default('engine'),
  statusCode: z.number().int().min(0).max(599).optional(),
  durationMs: z.number().int().min(0).optional(),
  detail: z.record(z.string(), z.unknown()).optional(),
});
export type CatalogCoverageItem = z.infer<typeof catalogCoverageItemSchema>;

/** M4: BRD rule payload for dashboard traceability matrix and permanent owner rules. */
export const brdRuleInputSchema = z.object({
  ruleKey: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,60}$/),
  title: z.string().min(3).max(200),
  category: z.string().min(2).max(60).default('general'),
  requirement: z.string().min(5).max(1200),
  citation: z.string().max(260).optional(),
  oracleId: z.string().max(80).optional(),
  surface: z.enum(['android', 'flutter', 'api', 'web', 'websocket', 'infra']).default('android'),
  source: z.enum(['manifest', 'owner-decision', 'manual']).default('manual'),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type BrdRuleInput = z.infer<typeof brdRuleInputSchema>;

/** M5: Input schema for full-catalog `api-coverage` sweep engine (100% of live OpenAPI operations). */
export const apiCoverageInputSchema = z.object({
  concurrency: z.number().int().min(1).max(12).default(4),
  timeoutMs: z.number().int().min(1000).max(30000).default(8000),
  /** Execute only operations matching this regex (omit for full 100% catalog sweep). */
  includePathRegex: z.string().max(240).optional(),
  /** Limit max operations (omit for full catalog). */
  maxOps: z.number().int().min(1).max(5000).optional(),
  /** Safe validation-only probe for destructive endpoints (uses synthetic nonexistent IDs / invalid validation body). */
  safeDestructiveProbe: z.boolean().default(true),
  /** Primary user role for standard authenticated endpoints. */
  userRole: z.string().max(40).default('userA'),
  /** Admin role for adminPathPrefixes endpoints. */
  adminRole: z.string().max(40).default('admin'),
});
export type ApiCoverageInput = z.infer<typeof apiCoverageInputSchema>;


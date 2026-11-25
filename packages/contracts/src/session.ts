import {z} from 'zod';

/**
 * M9 warm interactive sessions (developer MCP `ta_session_*`, `ta_preview_step`, `ta_locate_elements`). A session is a
 * running `session-web` / `session-mobile` job: policy, device grant, device lease and fencing come from the normal job
 * path. Commands are validated here on both sides (coordinator before queueing, worker before executing).
 */
export const SESSION_ENGINES = {web: 'session-web', mobile: 'session-mobile'} as const;
export const SESSION_IDLE_DEFAULT_MS = 10 * 60_000;

export const sessionStartSchema = z.object({
  project: z.string().min(1).max(120),
  environment: z.string().min(1).max(60).default('local'),
  surface: z.enum(['web', 'mobile']),
  deviceId: z.string().max(80).optional(),
  targetId: z.string().max(80).optional(),
  /** Web only: path or same-origin URL to open first (never another origin). */
  baseUrl: z.string().max(500).optional(),
  resetFixtures: z.boolean().default(false),
  idleTimeoutMs: z.number().int().min(30_000).max(30 * 60_000).default(SESSION_IDLE_DEFAULT_MS),
  /** How long `POST /api/v1/sessions` waits for the worker to report the session ready (1–60 s). */
  waitReadyMs: z.number().int().min(1000).max(60_000).default(45_000),
  /** Locator arm: `cache` (M9 default), `static` (exact-text selector, M8 baseline), `model-only` (model every step). */
  locatorMode: z.enum(['cache', 'static', 'model-only']).default('cache'),
  allowModel: z.boolean().default(true),
  model: z.string().max(120).optional(),
  branch: z.string().max(120).default('default'),
  /** Harness² v2 live A/B arm only: candidate locator weights / thresholds (validated again by the worker). */
  locatorWeights: z.record(z.string(), z.number().min(0).max(1)).optional(),
  locatorThresholds: z.object({hit: z.number().min(0.5).max(0.99), margin: z.number().min(0.02).max(0.5)}).strict().optional(),
  structuralRescue: z.boolean().optional(),
  /** Mobile only: pinned build to launch (the app must already be installed by a flutter-build/mobile job). */
  packageName: z.string().max(120).optional(),
}).strict();
export type SessionStart = z.infer<typeof sessionStartSchema>;

/** A locator target: an explicit candidate index from the last snapshot, a selector, coordinates, or an intent. */
export const sessionTargetSchema = z.object({
  index: z.number().int().min(0).max(5000).optional(),
  selector: z.string().max(300).optional(),
  text: z.string().max(200).optional(),
  role: z.string().max(60).optional(),
  point: z.tuple([z.number().int().min(0).max(10000), z.number().int().min(0).max(10000)]).optional(),
  intent: z.string().max(300).optional(),
}).strict().refine(t => Object.values(t).some(v => v !== undefined), 'target needs index, selector, text, role, point or intent');
export type SessionTarget = z.infer<typeof sessionTargetSchema>;

export const sessionStepSchema = z.discriminatedUnion('action', [
  z.object({action: z.literal('goto'), route: z.string().min(1).max(500)}).strict(),
  z.object({action: z.literal('tap'), target: sessionTargetSchema}).strict(),
  z.object({action: z.literal('type'), target: sessionTargetSchema.optional(), text: z.string().min(1).max(500), secretRef: z.string().max(80).optional()}).strict(),
  z.object({action: z.literal('press'), key: z.enum(['Enter', 'Tab', 'Escape', 'Back'])}).strict(),
  z.object({action: z.literal('scroll'), direction: z.enum(['up', 'down'])}).strict(),
  z.object({action: z.literal('wait'), ms: z.number().int().min(50).max(10_000)}).strict(),
  z.object({action: z.literal('assertVisible'), target: sessionTargetSchema, soft: z.boolean().default(false)}).strict(),
  z.object({action: z.literal('aiAction'), goal: z.string().min(4).max(300), maxSteps: z.number().int().min(1).max(6).default(3)}).strict(),
]);
export type SessionStep = z.infer<typeof sessionStepSchema>;

export const sessionCommandSchema = z.discriminatedUnion('op', [
  z.object({op: z.literal('ping')}).strict(),
  z.object({op: z.literal('snapshot'), screenshot: z.boolean().default(false)}).strict(),
  z.object({op: z.literal('locate'), intent: z.string().min(1).max(300), maxCandidates: z.number().int().min(1).max(20).default(5), flowKey: z.string().max(160).optional()}).strict(),
  z.object({op: z.literal('step'), step: sessionStepSchema, flowKey: z.string().max(160).optional(), screenshot: z.boolean().default(true)}).strict(),
  z.object({op: z.literal('oracle'), kind: z.enum(['brd', 'api-op', 'mailpit', 'ui-api-persistence']), spec: z.record(z.string(), z.unknown())}).strict(),
  z.object({op: z.literal('stop')}).strict(),
]);
export type SessionCommand = z.infer<typeof sessionCommandSchema>;

/** One live UI candidate as the session reports it (web: accessible nodes; mobile: Flutter semantics). */
export type SessionCandidate = {
  index: number; text: string; role: string; label: string; identifier: string;
  rect: [number, number, number, number]; enabled: boolean; editable: boolean;
  neighborText?: string; ancestorRoles?: string[]; hint?: string;
};

export type SessionStepResult = {
  ok: boolean; latencyMs: number; cacheHit: boolean; healed?: boolean; resolvedBy?: 'explicit' | 'cache' | 'deterministic' | 'model';
  routeBefore: string | null; routeAfter: string | null; screenshotArtifactId?: string; screenshotFile?: string;
  compactedTree: SessionCandidate[]; correlatedHttp: {method: string; path: string; status: number; ms?: number}[];
  consoleOrFlutterErrors: string[]; uiHealth?: unknown; temporalViolations: string[]; error?: string; softFailed?: boolean;
};

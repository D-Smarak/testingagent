import {z} from 'zod';
import {ENGINE_POLICY, engineSchema, type Engine} from './engines.ts';

/**
 * 24/7 multi-cadence scheduling (A5). Schedules are declared in the project manifest (versioned with the target,
 * portable across hosts); the coordinator keeps only their runtime state. Cadence names document intent and bound
 * the interval: a smoke check cannot be scheduled once a week, a nightly sweep cannot run every five minutes.
 */
export const CADENCES = {
  smoke: {minMinutes: 5, maxMinutes: 120},
  regression: {minMinutes: 60, maxMinutes: 720},
  exploration: {minMinutes: 360, maxMinutes: 2880},
  security: {minMinutes: 360, maxMinutes: 10080},
} as const;
export type Cadence = keyof typeof CADENCES;
export const cadenceSchema = z.enum(Object.keys(CADENCES) as [Cadence, ...Cadence[]]);

/**
 * Two worker lanes. `heavy` holds device control, builds, the Flutter SDK, containers and source work (one job at a
 * time, memory-admitted); `light` holds browser, HTTP and model-analysis work.
 */
export const LANES = ['heavy', 'light'] as const;
export type Lane = (typeof LANES)[number];
const HEAVY_ENGINES: readonly Engine[] = ['flutter-build', 'flutter-test', 'api-fuzz', 'image-scan', 'repo-secrets', 'static-analysis', 'apk-audit', 'apk-import', 'load', 'fault-injection'];
export function laneOf(engine: string): Lane {
  const cls = (ENGINE_POLICY as Record<string, string>)[engine];
  return cls === 'device' || cls === 'source' || (HEAVY_ENGINES as readonly string[]).includes(engine) ? 'heavy' : 'light';
}
export const enginesForLane = (lane: Lane) => (Object.keys(ENGINE_POLICY) as Engine[]).filter(e => laneOf(e) === lane);

/**
 * Concurrent jobs per lane on one worker. The heavy lane is always exactly one job (devices, builds, source repair,
 * emulators and the subscription CLI home are single-instance host resources). The light lane runs 1 job by default;
 * a worker may opt in to up to LIGHT_LANE_JOBS_MAX (`worker configure --light-jobs`, env TESTINGAGENT_LIGHT_JOBS).
 * The coordinator heartbeat renews at most HEARTBEAT_MAX_JOBS jobs per worker, so every job a worker can hold at once
 * must fit inside one heartbeat.
 */
export const HEAVY_LANE_JOBS = 1;
export const LIGHT_LANE_JOBS_DEFAULT = 1;
export const LIGHT_LANE_JOBS_MAX = 6;
export const HEARTBEAT_MAX_JOBS = 8;
if (HEAVY_LANE_JOBS + LIGHT_LANE_JOBS_MAX > HEARTBEAT_MAX_JOBS)
  throw Error(`Lane concurrency ${HEAVY_LANE_JOBS}+${LIGHT_LANE_JOBS_MAX} exceeds the ${HEARTBEAT_MAX_JOBS} jobs one heartbeat renews`);

/** Strict parse of a configured light-lane concurrency (CLI flag, saved config, env): an integer 1..LIGHT_LANE_JOBS_MAX. */
export function parseLightJobs(value: unknown): number {
  const n = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > LIGHT_LANE_JOBS_MAX)
    throw Error(`Light-lane jobs must be an integer from 1 to ${LIGHT_LANE_JOBS_MAX}`);
  return n;
}

/**
 * Jobs a worker may hold at once in a lane, read from the capabilities it reported. Heavy is always 1. A missing or
 * invalid light value (an older worker, a malformed report, a value above the maximum) falls back to 1: never more.
 */
export function laneCapacity(capabilities: unknown, lane: Lane): number {
  if (lane === 'heavy') return HEAVY_LANE_JOBS;
  const v = capabilities && typeof capabilities === 'object' ? (capabilities as {lightJobs?: unknown}).lightJobs : undefined;
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= LIGHT_LANE_JOBS_MAX ? v : LIGHT_LANE_JOBS_DEFAULT;
}

/**
 * Memory admission for one more job in a lane (MiB of available memory measured right before the lease request).
 * Heavy: the heavy minimum, as before. Light: one light minimum per light job already running plus one for the new
 * job, so the first light job needs exactly the light minimum (unchanged) and each further one needs one more.
 */
export function laneAdmissionMiB(lane: Lane, runningInLane: number, minMiB: Record<Lane, number>): number {
  return lane === 'heavy' ? minMiB.heavy : minMiB.light * (Math.max(0, runningInLane) + 1);
}

export const scheduleJobSchema = z.object({
  engine: engineSchema,
  target: z.string().optional(),
  scenario: z.string().max(160).optional(),
  input: z.record(z.string(), z.unknown()).default({}),
  /** Device engines: which granted device kind to use. No matching device ⇒ the slot is skipped, never failed. */
  device: z.enum(['physical', 'emulator', 'any']).optional(),
  /** Device engines: the allowlisted package (must also be granted on the chosen device). */
  packageName: z.string().optional(),
  /** Web jobs: pick the N least-recently-visited routes (seeds never visited first) instead of the whole matrix. */
  coverageRoutes: z.number().int().min(1).max(200).optional(),
}).strict();

export const scheduleSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
  cadence: cadenceSchema,
  environment: z.string(),
  intervalMinutes: z.number().int().min(5).max(10080),
  jitterSeconds: z.number().int().min(0).max(1800).default(60),
  enabled: z.boolean().default(true),
  jobs: z.array(scheduleJobSchema).min(1).max(12),
}).strict().superRefine((s, ctx) => {
  const range = CADENCES[s.cadence];
  if (s.intervalMinutes < range.minMinutes || s.intervalMinutes > range.maxMinutes)
    ctx.addIssue({code: 'custom', path: ['intervalMinutes'], message: `A ${s.cadence} cadence runs every ${range.minMinutes}-${range.maxMinutes} minutes`});
});
export type Schedule = z.infer<typeof scheduleSchema>;

/** Model spend caps. Free-only stays on until the owner activates paid zero-data-retention routing. */
export const budgetSchema = z.object({
  limitUsd: z.number().min(0),
  maxParallel: z.number().int().min(1).max(16),
  maxOutputTokens: z.number().int().min(1).max(65536),
  requestTimeoutSeconds: z.number().int().min(5).max(600),
  freeOnly: z.boolean(),
  dailyUsd: z.number().min(0).default(0),
  monthlyUsd: z.number().min(0).default(0),
  perJobUsd: z.number().min(0).default(0),
  /** Paid calls only through providers that are zero-data-retention (AGENTS.md). */
  requireZdrForPaid: z.boolean().default(true),
}).passthrough();
export type Budget = z.infer<typeof budgetSchema>;

/** Machine-readable CI result (`testingagent run … --json`). */
export const RUN_EXIT = {passed: 0, newSevereFindings: 1, blocked: 2, policy: 3, usage: 4} as const;
export type RunEnvelope = {
  schema: 'testingagent.run.v1';
  project: string; suite: string; environment?: string; startedAt: string; finishedAt: string;
  jobs: {id: string; engine: string; status: string; summary: string}[];
  newIncidents: {id: string; severity: string; title: string; location: string}[];
  exitCode: number; outcome: keyof typeof RUN_EXIT;
};

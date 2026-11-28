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

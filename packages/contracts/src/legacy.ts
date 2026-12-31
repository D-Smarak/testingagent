// Phase 1 contracts. Kept byte-compatible so pilot projects, scripts and tests keep working.
import {z} from 'zod';
import {engineSchema} from './engines.ts';
import {testTypeKeySchema} from './test-types.ts';

export const projectSchema = z.object({
  name: z.string().min(1).max(120),
  baseUrl: z.url().optional(),
  sourcePath: z.string().optional(),
  packageName: z.string().optional(),
  apkPath: z.string().optional(),
  writablePaths: z.array(z.string()).default([]),
  buildCommand: z.array(z.string()).optional(),
  testCommand: z.array(z.string()).optional(),
  startCommand: z.array(z.string()).optional(),
  repairPolicy: z.enum(['report', 'branch', 'integrate']).default('branch'),
  browserTest: z.string().optional(),
  maestroFlow: z.string().optional(),
  acceptanceFile: z.string().optional(),
  requirements: z.string().max(10000).optional(),
  autoRepair: z.boolean().default(false),
});
export type ProjectConfig = z.infer<typeof projectSchema>;

export const jobSchema = z.object({
  projectId: z.uuid(),
  engine: engineSchema,
  input: z.record(z.string(), z.unknown()).default({}),
  deviceId: z.string().optional(),
  maxAttempts: z.number().int().min(1).max(5).default(2),
  // Phase A additions (optional; legacy callers omit them).
  environment: z.string().min(1).max(40).optional(),
  targetId: z.string().min(1).max(80).optional(),
  scenarioId: z.string().min(1).max(160).optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
  packageName: z.string().optional(),
  /** The standard test type this job was started as (`test-types.ts`); it decides the engine. */
  testType: testTypeKeySchema.optional(),
});
export type JobInput = z.infer<typeof jobSchema>;

export const artifactSchema = z.object({
  jobId: z.uuid(),
  name: z.string().min(1).max(180).regex(/^[a-zA-Z0-9._-]+$/),
  mime: z.string().max(120),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().nonnegative(),
});
export type ArtifactInput = z.infer<typeof artifactSchema>;

export type JobStatus = 'queued' | 'running' | 'passed' | 'failed' | 'interrupted' | 'cancelled' | 'blocked';
export type Evidence = {id?: string; name: string; path?: string; mime: string; sha256?: string; size?: number; status?: 'available' | 'pending' | 'missing'};
export type EngineResult = {status: 'passed' | 'failed' | 'blocked'; summary: string; evidence: Evidence[]; details?: Record<string, unknown>; exitCode?: number};

/** Default free model aliases seeded in Phase 1; live values live in the `settings` table. */
export const models = {
  triage: 'liquid/lfm-2.5-2.6b:free',
  coding: 'cohere/north-mini-code:free',
  vision: 'nvidia/nemotron-3.5-super-vl:free',
  verification: 'recursive/flint-v1.0:free',
  escalation: 'nvidia/nemotron-3-ultra-550b-a55b:free',
};

/** The Phase 1 pilot package. Phase A authorization uses ANDROID_PACKAGE_ALLOWLIST (android.ts). */
export const devicePackage = 'internal.testingagent.pilot';

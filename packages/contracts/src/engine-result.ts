import {z} from 'zod';
import {assertionSchema} from './incident.ts';

export const liveApiInventorySchema = z.array(z.strictObject({
  schemaPath: z.string().startsWith('/').max(300),
  schemaSha256: z.string().regex(/^[a-f0-9]{64}$/),
  operations: z.array(z.strictObject({
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE']),
    path: z.string().startsWith('/').max(400).regex(/^\/[-A-Za-z0-9_./{}:~]*$/),
  })).max(10000),
})).max(12);

/** Phase A result extension. Legacy fields (status/summary/evidence/details) are unchanged. */
export const engineResultV2Extension = z.object({
  assertions: z.array(assertionSchema).max(5000).optional(),
  identity: z.object({sourceCommit: z.string().max(80).optional(), buildSha256: z.string().max(80).optional(), toolVersions: z.record(z.string(), z.string()).optional()}).optional(),
  executionStatus: z.enum(['completed', 'interrupted', 'infrastructure-error', 'policy-blocked', 'cancelled']).optional(),
  testOutcome: z.enum(['passed', 'failed', 'unknown']).optional(),
});

/**
 * Closed list of infrastructure error classes (`details.errorClass` on a `blocked` result). A result carrying one produced
 * no product verdict: the coordinator opens no incident and queues no repair for it. Worker side: shared/error-class.ts.
 */
export const ERROR_CLASSES = [
  /** A JavaScript runtime fault (TypeError/ReferenceError) inside TestingAgent's own engine code. */
  'engine-exception',
  /** A runner or tool could not be started (spawn ENOENT/EACCES), or the browser child died before navigating. */
  'tool-crash',
  /** The target answered 502/503 or refused the connection on an engine's first request, before any check ran. */
  'upstream-unavailable',
  /** The TestingAgent coordinator API rejected or did not answer a worker request (marked by worker `runtime.api`). */
  'coordinator-error',
  /** W11: free disk on the worker's state volume was below `TESTINGAGENT_MIN_FREE_DISK_GIB` before a device job started. */
  'host-disk-low',
] as const;
export type ErrorClass = (typeof ERROR_CLASSES)[number];
const KNOWN_ERROR_CLASSES = new Set<string>(ERROR_CLASSES);
export const isErrorClass = (value: unknown): value is ErrorClass => typeof value === 'string' && KNOWN_ERROR_CLASSES.has(value);

/** A blocked result the worker attributed to a known infrastructure class (never a product verdict). */
export const infrastructureBlocked = (result: {status?: unknown; details?: {errorClass?: unknown} | null} | null | undefined) =>
  result?.status === 'blocked' && isErrorClass(result.details?.errorClass);

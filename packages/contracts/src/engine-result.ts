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

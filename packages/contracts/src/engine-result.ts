import {z} from 'zod';
import {assertionSchema} from './incident.ts';

/** Phase A result extension. Legacy fields (status/summary/evidence/details) are unchanged. */
export const engineResultV2Extension = z.object({
  assertions: z.array(assertionSchema).max(5000).optional(),
  identity: z.object({sourceCommit: z.string().max(80).optional(), buildSha256: z.string().max(80).optional(), toolVersions: z.record(z.string(), z.string()).optional()}).optional(),
  executionStatus: z.enum(['completed', 'interrupted', 'infrastructure-error', 'policy-blocked', 'cancelled']).optional(),
  testOutcome: z.enum(['passed', 'failed', 'unknown']).optional(),
});

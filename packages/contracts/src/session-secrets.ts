import {z} from 'zod';

/** Per-session / project secrets typed into the dashboard. Values live only in OpenBao; models see names and kinds. */
export const SESSION_SECRET_KINDS = ['password', 'api-key', 'token', 'otp', 'other'] as const;
export const sessionSecretKindSchema = z.enum(SESSION_SECRET_KINDS);
export const sessionSecretNameSchema = z.string().min(1).max(60).regex(/^[A-Za-z0-9 _.-]+$/, 'Letters, digits, space, _ . - only');
export const sessionSecretCreateSchema = z.object({
  name: sessionSecretNameSchema,
  kind: sessionSecretKindSchema,
  value: z.string().min(1).max(4096),
  scope: z.enum(['session', 'project']),
});
export const MAX_SESSION_SECRETS_PER_JOB = 10;
/** Ids a caller lists in the job input to attach secrets. */
export const sessionSecretIdsSchema = z.array(z.uuid()).max(MAX_SESSION_SECRETS_PER_JOB);
/** What the coordinator leaves in the job input after attaching: names and kinds only, never values. */
export const sessionSecretRefSchema = z.object({id: z.uuid(), name: sessionSecretNameSchema, kind: sessionSecretKindSchema});
export type SessionSecretRef = z.infer<typeof sessionSecretRefSchema>;
/** Secrets can be attached to explorer jobs only. */
export const isSecretCapableJob = (engine: string, input: any) => engine === 'mobile-explore' || (engine === 'web' && input?.mode === 'explore');

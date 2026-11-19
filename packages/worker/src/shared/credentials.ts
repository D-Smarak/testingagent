import {api} from '../runtime.ts';

/**
 * Credential resolution goes through the coordinator broker (fenced job, declared ref, audited).
 * Tests substitute `credentialResolver.resolve`; job input cannot reach this object.
 */
export const credentialResolver = {
  resolve: async (job: any, ref: string): Promise<Record<string, string>> => (await api(`/api/v1/jobs/${job.id}/credentials`, {ref}, job)).value,
};
export const resolveCredential = (job: any, ref: string) => credentialResolver.resolve(job, ref);

/** Credentials for each requested account role declared by the job's environment. Missing roles are reported, not guessed. */
export async function resolveAccounts(job: any, roles: string[]) {
  const accounts = job.environment?.config?.accounts ?? {};
  const found: Record<string, Record<string, string>> = {};
  const missing: string[] = [];
  for (const role of roles) {
    if (!accounts[role]) {
      missing.push(role);
      continue;
    }
    try {
      found[role] = await resolveCredential(job, accounts[role]);
    } catch {
      missing.push(role);
    }
  }
  return {found, missing};
}

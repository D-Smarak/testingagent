import {api} from '../runtime.ts';

/** Resolve a declared credential reference for the running job (coordinator-brokered, audited). */
export async function resolveCredential(job: any, ref: string): Promise<Record<string, string>> {
  const r = await api(`/api/v1/jobs/${job.id}/credentials`, {ref}, job);
  return r.value;
}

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

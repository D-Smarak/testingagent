import {api} from '../runtime.ts';
import {redactSecretValues, registerSecretValues, unregisterSecretValues} from './redact.ts';

export type ResolvedSessionSecret = {id: string; name: string; kind: string; value: string};
export type SessionSecretSet = {
  secrets: ResolvedSessionSecret[];
  byName: Map<string, ResolvedSessionSecret>;
  /** Replace every secret value (length >= 4) with [SECRET:NAME]. */
  redact: (text: string) => string;
  /** Names and kinds only: safe for prompts. */
  describe: () => {name: string; kind: string}[];
  dispose: () => void;
};

/** Test seam: the broker call. Job input can never reach this object. */
export const sessionSecretResolver = {
  resolve: async (job: any, id: string): Promise<{name: string; kind: string; value: string}> => api(`/api/v1/jobs/${job.id}/session-secrets/${id}`, {}, job),
};

/** Build the redactor and lookup table from resolved secrets. Registers the values with the process-wide redactor. */
export function buildSessionSecretSet(owner: string, secrets: ResolvedSessionSecret[]): SessionSecretSet {
  registerSecretValues(owner, secrets);
  const byName = new Map(secrets.map(s => [s.name.toLowerCase(), s]));
  return {
    secrets, byName,
    redact: (text: string) => {
      let out = String(text);
      for (const s of [...secrets].sort((a, b) => b.value.length - a.value.length)) if (s.value.length >= 4) out = out.split(s.value).join(`[SECRET:${s.name}]`);
      return out;
    },
    describe: () => secrets.map(s => ({name: s.name, kind: s.kind})),
    dispose: () => unregisterSecretValues(owner),
  };
}

/**
 * Resolve all of a job's attached secrets (names listed in `input.sessionSecrets`). Unresolvable ones are skipped and
 * reported by name so the run continues without them. Remember to `dispose()` when the job ends.
 */
export async function loadSessionSecrets(job: any): Promise<SessionSecretSet & {missing: string[]}> {
  const listed: {id: string; name: string}[] = Array.isArray(job.input?.sessionSecrets) ? job.input.sessionSecrets : [];
  const resolved: ResolvedSessionSecret[] = [];
  const missing: string[] = [];
  for (const ref of listed) {
    try {
      const r = await sessionSecretResolver.resolve(job, ref.id);
      resolved.push({id: ref.id, name: r.name, kind: r.kind, value: r.value});
    } catch {
      missing.push(ref.name);
    }
  }
  return {...buildSessionSecretSet(job.id, resolved), missing};
}

export {redactSecretValues};

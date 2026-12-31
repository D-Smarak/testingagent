import fs from 'node:fs';
import {CLAIMS_PER_CALL, TokenBudget, verdictsOf, verifierRequest, type Claim, type ClaimVerdict} from '../../contracts/src/team.ts';
import {subscriptionStructured, type CliSchema, type ModelAccess} from './repair/codex-review.ts';
import {redactText} from './shared/redact.ts';
import {untrustedSnippet} from './shared/untrusted.ts';

type Structured = (model: string, prompt: string, schema: CliSchema, opts: {access: ModelAccess; timeoutMs?: number; signal?: AbortSignal; images?: string[]}) => Promise<{value: Record<string, unknown>; tokens?: number; usage?: {usd?: number}}>;
export type VerifyOptions = {
  model: string; access: ModelAccess; budget: TokenBudget; rules?: string; signal?: AbortSignal;
  /** Where the picture of a claim is; undefined when there is none. */
  picture?: (name: string) => string | undefined; structured?: Structured;
};

/** Asks a model that has not seen the run to disprove each claim. What it could not judge stays "unsure" with the reason. */
export async function verifyClaims(claims: Claim[], o: VerifyOptions): Promise<ClaimVerdict[]> {
  const structured: Structured = o.structured ?? subscriptionStructured, out: ClaimVerdict[] = [];
  // Claims without a picture are short, so more of them fit in one call.
  const groups: Claim[][] = [];
  for (const [list, size] of [[claims.filter(c => c.picture), CLAIMS_PER_CALL], [claims.filter(c => !c.picture), CLAIMS_PER_CALL * 3]] as const)
    for (let i = 0; i < list.length; i += size) groups.push(list.slice(i, i + size));
  let failed: string | undefined;
  for (const group of groups) {
    if (failed || !o.budget.open) {
      out.push(...verdictsOf(group, undefined, failed ?? 'Not checked: the limit on model use is reached'));
      continue;
    }
    const images: string[] = [], shown = group.map(c => {
      const file = c.picture && o.picture?.(c.picture);
      if (!file || !fs.existsSync(file)) return {...c, picture: undefined};
      images.push(fs.readFileSync(file).toString('base64'));
      return c;
    });
    const {prompt, schema} = verifierRequest(shown, {rules: o.rules, quote: untrustedSnippet});
    try {
      const r = await structured(o.model, prompt, schema, {access: o.access, timeoutMs: 180_000, signal: o.signal, images});
      o.budget.add(r.tokens, r.usage?.usd);
      out.push(...verdictsOf(group, r.value));
    } catch (e) {
      if (o.signal?.aborted) throw e;
      o.budget.add();
      // The plan limit or a lost sign-in would fail every further call too.
      failed = 'Not checked: ' + redactText(String((e as Error).message ?? e)).slice(0, 200);
      out.push(...verdictsOf(group, undefined, failed));
    }
  }
  return claims.map(c => out.find(v => v.id === c.id)!);
}

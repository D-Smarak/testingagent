import {Http, signIn, type Account, type Session} from './client.ts';
import {cleanup, type Ctx} from './context.ts';
import type {Finding, Outcome} from './matching.ts';
import {runWallet} from './wallet.ts';
import {runAuthz} from './authz.ts';
import {runChatWs} from './chatws.ts';
import {runSession} from './session.ts';

export const ORACLE_STAGES = ['wallet', 'authz', 'chat', 'session'] as const;
const NAMES = ['user1', 'user2', 'host1', 'host2', 'seller1', 'seller2'] as const;

/** seller2's password may be left as `original + Zz9!` if a previous run died mid-change; restore it first. */
async function recoverSeller2(http: Http, accounts: Account[]) {
  const a = accounts.find(x => x.username === 'ta_w11_seller2')!;
  const ok = await http.call('POST', '/api/v1/usermanagement/auth/signin/', {body: {method: 'email', email: a.email, password: a.password}});
  if (ok.status === 200) return;
  const temp = await http.call('POST', '/api/v1/usermanagement/auth/signin/', {body: {method: 'email', email: a.email, password: `${a.password}Zz9!`}});
  const token = temp.json?.tokens?.access;
  if (token) await http.call('POST', '/api/v1/usermanagement/auth/change-password/', {token, body: {old_password: `${a.password}Zz9!`, new_password: a.password}});
}

export type OracleRun = {findings: Finding[]; outcomes: Outcome[]; notes: string[]; errors: string[]};

/** One oracle run over the six test accounts; shared by the worker engine `api-oracles` and `scripts/w11/run-oracles.ts`. */
export async function runOracles(http: Http, accounts: Account[], opts: {only?: Set<string>; overspend?: boolean; restoreRupins?: (username: string, deficit: number) => Promise<void>; log?: (l: string) => void} = {}): Promise<OracleRun> {
  const log = opts.log ?? (() => {});
  const only = opts.only ?? new Set<string>(ORACLE_STAGES);
  await recoverSeller2(http, accounts);
  const byName = (n: string) => accounts.find(a => a.username === `ta_w11_${n}`)!;
  const s = {} as Record<(typeof NAMES)[number], Session>;
  for (const n of NAMES) s[n] = await signIn(http, byName(n));
  const ctx: Ctx = {http, s, findings: [], outcomes: [], cleanups: [], notes: [], log, opts: {overspend: opts.overspend ?? false, restoreRupins: opts.restoreRupins}};
  const stages: Array<[string, (c: Ctx) => Promise<void>]> = [['wallet', runWallet], ['authz', runAuthz], ['chat', runChatWs], ['session', runSession]];
  const errors: string[] = [];
  try {
    for (const [name, fn] of stages) {
      if (!only.has(name)) continue;
      log(`== ${name}`);
      const before = ctx.findings.length;
      try { await fn(ctx); } catch (e: any) {
        if (e?.name === 'AbortError' || e?.message === 'Job aborted') throw e;
        errors.push(`${name}: ${String(e?.message ?? e).slice(0, 200)}`); log(`${name} stopped: ${errors.at(-1)}`);
      }
      log(`   ${ctx.findings.length - before} finding(s), ${http.requests} requests so far`);
    }
  } finally {
    await cleanup(ctx);
    for (const n of NAMES) await http.call('POST', '/api/v1/usermanagement/auth/logout/', {token: s[n].access, body: {refresh: s[n].refresh}}).catch(() => {});
  }
  return {findings: ctx.findings, outcomes: ctx.outcomes, notes: ctx.notes, errors};
}

export function summarizeOutcomes(outcomes: Outcome[]) {
  const out: Record<string, {pass: number; fail: number; inconclusive: number}> = {};
  for (const o of outcomes) { const k = `${o.oracle}/${o.defectClass}`; (out[k] ??= {pass: 0, fail: 0, inconclusive: 0})[o.verdict]++; }
  return out;
}

/**
 * W11 Y2.2: API oracles against staging.
 *   tsx scripts/w11/run-oracles.ts [--base https://dev.nepolive.com] [--only wallet,authz,chat,session] [--no-overspend]
 *                                 [--accounts .state/fleet/w11/staging-accounts.json] [--out .state/reports/fleet/W11/Y2.2]
 * Test accounts only, at most 100 requests per minute, nothing real is paid or sent. Reports are redacted.
 * Findings are written as a coordinator assertion list (`assertions.json`); the coordinator raises incidents from
 * assertions that a worker job reports, so there is no direct incident endpoint to call from here.
 */
import fs from 'node:fs';
import path from 'node:path';
import {Http, loadAccounts, secretsOf, signIn, type Session} from './oracles/client.ts';
import {cleanup, type Ctx} from './oracles/context.ts';
import {toAssertions, type Finding, type Outcome} from './oracles/matching.ts';
import {runWallet} from './oracles/wallet.ts';
import {runAuthz} from './oracles/authz.ts';
import {runChatWs} from './oracles/chatws.ts';
import {runSession} from './oracles/session.ts';
import {render} from './oracles/report.ts';

const arg = (name: string, d?: string) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : d; };
const flag = (name: string) => process.argv.includes(name);

const base = arg('--base', 'https://dev.nepolive.com')!;
if (!/^https:\/\/dev\.nepolive\.com\/?$/.test(base)) throw new Error('W11 oracles run only against the staging server https://dev.nepolive.com');
const only = new Set((arg('--only', 'wallet,authz,chat,session')!).split(','));
const accountsFile = arg('--accounts', '.state/fleet/w11/staging-accounts.json')!;
const outDir = arg('--out', '.state/reports/fleet/W11/Y2.2')!;

const accounts = loadAccounts(accountsFile);
const secrets = secretsOf(accounts);
const http = new Http(base.replace(/\/$/, ''), secrets, 100);
const log = (l: string) => console.log(l);

/** seller2's password may be left as `original + Zz9!` if a previous run died mid-change; restore it first. */
async function recoverSeller2() {
  const a = accounts.find(x => x.username === 'ta_w11_seller2')!;
  const ok = await http.call('POST', '/api/v1/usermanagement/auth/signin/', {body: {method: 'email', email: a.email, password: a.password}});
  if (ok.status === 200) return;
  const temp = await http.call('POST', '/api/v1/usermanagement/auth/signin/', {body: {method: 'email', email: a.email, password: `${a.password}Zz9!`}});
  const token = temp.json?.tokens?.access;
  if (token) await http.call('POST', '/api/v1/usermanagement/auth/change-password/', {token, body: {old_password: `${a.password}Zz9!`, new_password: a.password}});
}

async function main() {
  const started = new Date().toISOString();
  await recoverSeller2();
  const byName = (n: string) => accounts.find(a => a.username === `ta_w11_${n}`)!;
  const names = ['user1', 'user2', 'host1', 'host2', 'seller1', 'seller2'] as const;
  const s = {} as Record<(typeof names)[number], Session>;
  for (const n of names) s[n] = await signIn(http, byName(n));
  const ctx: Ctx = {http, s, findings: [], outcomes: [], cleanups: [], log, opts: {overspend: !flag('--no-overspend')}};
  const stages: Array<[string, (c: Ctx) => Promise<void>]> = [['wallet', runWallet], ['authz', runAuthz], ['chat', runChatWs], ['session', runSession]];
  const errors: string[] = [];
  for (const [name, fn] of stages) {
    if (!only.has(name)) continue;
    log(`== ${name}`);
    const before = ctx.findings.length;
    try { await fn(ctx); } catch (e: any) { errors.push(`${name}: ${String(e?.message ?? e).slice(0, 200)}`); log(`${name} stopped: ${errors.at(-1)}`); }
    log(`   ${ctx.findings.length - before} finding(s), ${http.requests} requests so far`);
  }
  await cleanup(ctx);
  for (const n of names) await http.call('POST', '/api/v1/usermanagement/auth/logout/', {token: s[n].access, body: {refresh: s[n].refresh}});
  const finished = new Date().toISOString();

  fs.mkdirSync(outDir, {recursive: true});
  const stamp = started.replace(/[:.]/g, '-');
  const result = {started, finished, base, requests: http.requests, errors, findings: ctx.findings, outcomes: summary(ctx.outcomes)};
  fs.writeFileSync(path.join(outDir, `run-${stamp}.json`), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(outDir, `assertions-${stamp}.json`), JSON.stringify(toAssertions(ctx.findings, ctx.outcomes), null, 2));
  fs.writeFileSync(path.join(outDir, `report-${stamp}.md`), render(result));
  fs.writeFileSync(path.join(outDir, 'latest.md'), render(result));
  log(`${ctx.findings.length} finding(s); ${http.requests} requests; report in ${outDir}`);
}

function summary(outcomes: Outcome[]) {
  const out: Record<string, {pass: number; fail: number; inconclusive: number}> = {};
  for (const o of outcomes) { const k = `${o.oracle}/${o.defectClass}`; (out[k] ??= {pass: 0, fail: 0, inconclusive: 0})[o.verdict]++; }
  return out;
}

await main();
export type {Finding};

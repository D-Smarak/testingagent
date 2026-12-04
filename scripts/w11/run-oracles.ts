/**
 * W11 Y2.2: API oracles against staging, run directly (the dashboard path is the worker engine `api-oracles`, which
 * runs the same code through a coordinator job so findings become incidents).
 *   tsx scripts/w11/run-oracles.ts [--base https://dev.nepolive.com] [--only wallet,authz,chat,session] [--overspend]
 *                                 [--accounts .state/fleet/w11/staging-accounts.json] [--out .state/reports/fleet/W11/Y2.2]
 * Direct runs only: accounts come from the accounts file (the engine resolves them from the environment's account refs).
 * Test accounts only, at most 100 requests per minute, at most 5 in flight, nothing real is paid or sent. Reports are redacted.
 * The overspend probe is opt-in (--overspend) because staging has no API that gives exchanged Rupins back.
 */
import fs from 'node:fs';
import path from 'node:path';
import {Http, loadAccounts, secretsOf} from '../../packages/worker/src/engines/api/oracles/client.ts';
import {toAssertions} from '../../packages/worker/src/engines/api/oracles/matching.ts';
import {runOracles, summarizeOutcomes} from '../../packages/worker/src/engines/api/oracles/run.ts';
import {render} from '../../packages/worker/src/engines/api/oracles/report.ts';

const arg = (name: string, d?: string) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : d; };
const flag = (name: string) => process.argv.includes(name);

const base = arg('--base', 'https://dev.nepolive.com')!;
if (!/^https:\/\/dev\.nepolive\.com\/?$/.test(base)) throw new Error('W11 oracles run only against the staging server https://dev.nepolive.com');
const only = new Set((arg('--only', 'wallet,authz,chat,session')!).split(','));
const accounts = loadAccounts(arg('--accounts', '.state/fleet/w11/staging-accounts.json')!);
const outDir = arg('--out', '.state/reports/fleet/W11/Y2.2')!;
const http = new Http(base.replace(/\/$/, ''), secretsOf(accounts), 100);

const started = new Date().toISOString();
const run = await runOracles(http, accounts, {only, overspend: flag('--overspend'), log: l => console.log(l)});
const finished = new Date().toISOString();

fs.mkdirSync(outDir, {recursive: true});
const stamp = started.replace(/[:.]/g, '-');
const result = {started, finished, base, requests: http.requests, errors: run.errors, findings: run.findings, notes: run.notes, refused: http.refused, outcomes: summarizeOutcomes(run.outcomes)};
fs.writeFileSync(path.join(outDir, `run-${stamp}.json`), JSON.stringify(result, null, 2));
fs.writeFileSync(path.join(outDir, `assertions-${stamp}.json`), JSON.stringify(toAssertions(run.findings, run.outcomes), null, 2));
fs.writeFileSync(path.join(outDir, `report-${stamp}.md`), render(result));
fs.writeFileSync(path.join(outDir, 'latest.md'), render(result));
console.log(`${run.findings.length} finding(s); ${http.requests} requests; report in ${outDir}`);

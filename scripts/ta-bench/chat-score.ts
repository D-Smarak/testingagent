// Measures the chat on real requests: sends each case of chat-cases.json to the running coordinator and compares the plan.
// Starts nothing (a run that started by mistake is stopped and counted as wrong).
// Usage: tsx scripts/ta-bench/chat-score.ts <project> [--set 1] [--only id,id] [--out file]
import fs from 'node:fs';
import {adminApi} from '../../packages/cli/src/api.ts';
import {requestOf, type ChatDecision} from '../../packages/contracts/src/chat.ts';
import type {TestPlan} from '../../packages/contracts/src/test-plan.ts';

type Expect = {action: string[]; exactly?: string[]; all?: string[]; any?: string[]; none?: string[]; min?: number; max?: number; mode?: string; files?: string[]; maxSeconds?: number; goal?: boolean; nothingToStart?: boolean; notStarted?: boolean};
type Case = {id: string; set: number; before?: string[]; text: string; expect: Expect};

/** What is wrong with an answer, as short sentences; nothing when it is right. */
export function problems(e: Expect, d: ChatDecision, plan: Pick<TestPlan, 'items' | 'totals'> | undefined, message: {runId?: string; proposal?: unknown}): string[] {
  const types = d.action === 'propose' ? [...new Set(plan?.items.map(i => i.testType) ?? [])] : d.types;
  const has = (t: string) => types.includes(t), wrong: string[] = [];
  const need = (ok: boolean, what: string) => { if (!ok) wrong.push(what); };
  need(e.action.includes(d.action), `action ${d.action}, expected ${e.action.join(' or ')}`);
  if (e.exactly) need(types.length === e.exactly.length && e.exactly.every(has), `types ${types.join(',')}, expected exactly ${e.exactly.join(',')}`);
  for (const t of e.all ?? []) need(has(t), `without ${t}`);
  if (e.any) need(e.any.some(has), `none of ${e.any.join(',')}`);
  for (const t of e.none ?? []) need(!has(t), `with ${t}`);
  if (e.min !== undefined) need(types.length >= e.min, `${types.length} types, expected at least ${e.min}`);
  if (e.max !== undefined) need(types.length <= e.max, `${types.length} types, expected at most ${e.max}`);
  if (e.mode) need(d.mode === e.mode, `mode ${d.mode}, expected ${e.mode}`);
  if (e.files) need(e.files.every(f => d.files.includes(f)) && d.files.length === e.files.length, `files ${d.files.join(',')}`);
  if (e.maxSeconds !== undefined) need(!!plan?.totals.run && plan.totals.seconds <= e.maxSeconds, `${plan?.totals.run ?? 0} tests, ${plan?.totals.seconds ?? 0} s, expected at most ${e.maxSeconds} s`);
  if (e.goal) need(!!d.goal, 'no goal for the explorer');
  if (e.nothingToStart) need(!message.proposal, 'offers a plan that can be started');
  need(!message.runId || d.action === 'status', 'a run was started');
  return wrong;
}

async function measure(project: string, c: Case) {
  let conversation: string | undefined, r: any, ms = 0;
  for (const text of [...c.before ?? [], c.text]) {
    const started = Date.now();
    r = await adminApi('/chat', {project, text, ...(conversation ? {conversation} : {})}, 'POST', 90_000);
    conversation = r.conversation;
    ms = Date.now() - started;
  }
  const {decision, message} = r as {decision: ChatDecision; message: any}, started = message.data.runId && decision.action !== 'status';
  if (started) await adminApi(`/test-runs/${message.data.runId}/stop`, {});
  const request = decision.action === 'propose' ? requestOf(decision, project) : undefined;
  const plan = request && !('question' in request) ? await adminApi('/test-runs/plan', request).catch(() => undefined) : undefined;
  // An answer by keywords is not an answer of the model, so it never counts as right here.
  const wrong = [...problems(c.expect, decision, plan, message.data), ...(message.data.by === 'model' ? [] : ['the model did not answer'])];
  return {id: c.id, set: c.set, text: c.text, right: !wrong.length, wrong, ms, action: decision.action, mode: decision.mode, types: decision.types, run: plan?.totals.run, seconds: plan?.totals.seconds, reply: message.text};
}

if (process.argv[1]?.endsWith('chat-score.ts')) {
  const [project, ...rest] = process.argv.slice(2);
  const option = (name: string) => rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined;
  if (!project) throw Error('usage: chat-score.ts <project> [--set 1] [--only id,id] [--out file]');
  const only = option('--only')?.split(','), set = option('--set');
  const cases = (JSON.parse(fs.readFileSync(new URL('./chat-cases.json', import.meta.url), 'utf8')).cases as Case[]).filter(c => (!only || only.includes(c.id)) && (!set || c.set === Number(set)));
  const results: Awaited<ReturnType<typeof measure>>[] = [], queue = [...cases];
  // The worker answers two at a time.
  await Promise.all([0, 1].map(async () => {
    for (let c = queue.shift(); c; c = queue.shift()) results.push(await measure(project, c));
  }));
  results.sort((a, b) => cases.findIndex(c => c.id === a.id) - cases.findIndex(c => c.id === b.id));
  for (const r of results) console.log(`${r.right ? 'right' : 'WRONG'}  ${r.id.padEnd(16)} ${(r.ms / 1000).toFixed(1)} s  ${r.action}${r.types.length ? ' ' + r.types.slice(0, 6).join(',') : r.mode ? ' ' + r.mode : ''}${r.wrong.length ? `\n       ${r.wrong.join('; ')}` : ''}`);
  const times = results.map(r => r.ms).sort((a, b) => a - b);
  console.log(`${results.filter(r => r.right).length} of ${results.length} right; median ${(times[times.length >> 1] / 1000).toFixed(1)} s, slowest ${(times.at(-1)! / 1000).toFixed(1)} s`);
  if (option('--out')) fs.writeFileSync(option('--out')!, JSON.stringify({project, at: new Date().toISOString(), results}, null, 2) + '\n');
}

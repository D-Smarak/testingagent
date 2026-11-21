// A4 live provider checks through the real coordinator gateway (tiny synthetic prompts, no target data):
// 1. OpenRouter's account-wide free quota trips for real and the same request fails over to Google AI Studio.
// 2. A Gemini 3 multi-turn tool loop works when the client drops thought signatures (the gateway restores them).
// 3. A conversation carrying tool calls produced by another provider is accepted (documented skip marker).
// The synthetic job is closed afterwards; its model_usage rows stay as audit.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {db} from '../../apps/coordinator/src/db.ts';
import {scopedToken} from '../../apps/coordinator/src/models.ts';
import {adminApi, server} from '../admin.ts';
import {state} from '../../packages/worker/src/runtime.ts';

const project = await adminApi('/projects', {name: 'model-capability-probes', repairPolicy: 'report'});
const jobId = crypto.randomUUID();
await db.query("INSERT INTO jobs(id,project_id,engine,input,status,max_attempts) VALUES($1,$2,'command','{\"integration\":\"a4-provider-live\"}','running',1)", [jobId, project.id]);
const token = await scopedToken(jobId);
const tool = {type: 'function', function: {name: 'lookup', description: 'Look up a value by key.', parameters: {type: 'object', properties: {key: {type: 'string'}}, required: ['key']}}};
const record = {type: 'function', function: {name: 'record_probe', description: 'Record the answer.', parameters: {type: 'object', properties: {value: {type: 'string'}}, required: ['value']}}};
const results: any[] = [];
async function ask(label: string, body: any) {
  const started = Date.now();
  const r = await fetch(server + '/model/v1/chat/completions', {method: 'POST', headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'}, body: JSON.stringify(body), signal: AbortSignal.timeout(300_000)});
  const j: any = await r.json();
  const message = j.choices?.[0]?.message;
  results.push({label, requested: body.model, http: r.status, ms: Date.now() - started, servedBy: j.testingagent?.servedBy, provider: j.testingagent?.provider,
    attempts: j.testingagent?.attempts, toolCalls: (message?.tool_calls ?? []).map((t: any) => ({name: t.function?.name, hasSignature: !!t.extra_content?.google?.thought_signature})), error: j.error ? String(j.error).slice(0, 300) : undefined});
  return {status: r.status, message};
}
try {
  // 1. Real quota exhaustion: an OpenRouter primary until its account quota trips, then the same request again.
  for (let i = 1; i <= 6; i++)
    await ask(`openrouter-primary-${i}`, {model: 'nvidia/nemotron-3.5-lightning:free', max_tokens: 256, messages: [{role: 'user', content: 'Bounded integration probe. Call record_probe with value READY.'}], tools: [record], tool_choice: {type: 'function', function: {name: 'record_probe'}}});
  // 2. Gemini multi-turn tool loop; the replayed assistant message omits extra_content exactly like Pi does.
  const first = await ask('gemini-turn-1', {model: 'aistudio/gemini-3.5-flash', max_tokens: 1024, messages: [{role: 'user', content: 'Use the lookup tool for key "colour", then answer with record_probe.'}], tools: [tool, record], tool_choice: 'auto'});
  const call = first.message?.tool_calls?.[0];
  if (call) {
    const replayed = {role: 'assistant', content: first.message.content ?? null, tool_calls: [{id: call.id, type: 'function', function: call.function}]};
    await ask('gemini-turn-2-signature-dropped-by-client', {model: 'aistudio/gemini-3.5-flash', max_tokens: 1024, tools: [tool, record], tool_choice: {type: 'function', function: {name: 'record_probe'}},
      messages: [{role: 'user', content: 'Use the lookup tool for key "colour", then answer with record_probe.'}, replayed, {role: 'tool', tool_call_id: call.id, content: 'colour = teal'}]});
  }
  // 3. History with a tool call that a different provider produced (cross-provider failover mid-conversation).
  await ask('gemini-foreign-tool-call-history', {model: 'aistudio/gemini-3.5-flash', max_tokens: 1024, tools: [tool, record], tool_choice: {type: 'function', function: {name: 'record_probe'}},
    messages: [{role: 'user', content: 'Use lookup for key "size", then answer with record_probe.'}, {role: 'assistant', content: null, tool_calls: [{id: 'call_openrouter_1', type: 'function', function: {name: 'lookup', arguments: '{"key":"size"}'}}]},
      {role: 'tool', tool_call_id: 'call_openrouter_1', content: 'size = 7'}]});
} finally {
  await db.query("UPDATE jobs SET status='cancelled',updated_at=now() WHERE id=$1", [jobId]);
  await db.query('UPDATE model_tokens SET revoked=true WHERE job_id=$1', [jobId]);
}
const usage = (await db.query('SELECT model,status,outcome,actual_usd,tier,attempt FROM model_usage WHERE job_id=$1 ORDER BY created_at', [jobId])).rows;
const out = path.join(state, 'reports/phase-a/A4/provider-live.json');
fs.writeFileSync(out, JSON.stringify({time: new Date().toISOString(), jobId, results, usage, totalUsd: usage.reduce((n, u) => n + Number(u.actual_usd ?? 0), 0)}, null, 2));
console.log(JSON.stringify(results.map(r => ({label: r.label, http: r.http, servedBy: r.servedBy, outcomes: r.attempts?.map((a: any) => a.outcome), toolCalls: r.toolCalls, error: r.error})), null, 1));
await db.end();

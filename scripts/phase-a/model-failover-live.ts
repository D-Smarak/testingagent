// Live B1 exercise through the real coordinator gateway (free models only, tiny prompts, no target data).
// 1. tier:light / tier:vision requests are served by probed free candidates.
// 2. The triage role is pointed at a free model that was rate-limited upstream; a real 429 must fail over.
// Settings are restored in `finally`; the synthetic job is closed (its model_usage rows stay as audit).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {db} from '../../apps/coordinator/src/db.ts';
import {scopedToken} from '../../apps/coordinator/src/models.ts';
import {solidPng} from '../../apps/coordinator/src/services/model-probe.ts';
import {adminApi, server} from '../admin.ts';
import {state} from '../../packages/worker/src/runtime.ts';

const tiersOnly = process.argv.includes('--tiers-only');
const limited = process.argv.slice(2).find(a => !a.startsWith('--')) ?? 'google/gemma-4-31b-it:free';
const out = path.join(state, tiersOnly ? 'reports/phase-a/final/model-tiers-live.json' : 'reports/phase-a/wave-1/model-failover-live.json');
const project = await adminApi('/projects', {name: 'model-capability-probes', repairPolicy: 'report'});
const jobId = crypto.randomUUID();
await db.query("INSERT INTO jobs(id,project_id,engine,input,status,max_attempts) VALUES($1,$2,'command','{\"integration\":\"model-failover\"}','running',1)", [jobId, project.id]);
const roles = await adminApi('/settings/models');
const results: any[] = [];
const tool = {type: 'function', function: {name: 'record_probe', description: 'Record the answer.', parameters: {type: 'object', properties: {value: {type: 'string'}}, required: ['value']}}};
async function ask(label: string, model: string, content: any) {
  const token = await scopedToken(jobId);
  const started = Date.now();
  const r = await fetch(server + '/model/v1/chat/completions', {
    method: 'POST', headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
    body: JSON.stringify({model, max_tokens: 128, messages: [{role: 'user', content}], tools: [tool], tool_choice: {type: 'function', function: {name: 'record_probe'}}}),
    signal: AbortSignal.timeout(300_000),
  });
  const j: any = await r.json();
  const value = (() => { try { return JSON.parse(j.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments).value; } catch { return undefined; } })();
  results.push({label, requested: model, http: r.status, ms: Date.now() - started, servedBy: j.testingagent?.servedBy, attempts: j.testingagent?.attempts, value, error: r.ok ? undefined : j.error});
  console.log(JSON.stringify(results.at(-1)));
}
let status = 'passed';
try {
  await ask('tier-light', 'tier:light', 'Call record_probe with value READY.');
  await ask('tier-vision-image', 'tier:vision', [{type: 'text', text: 'The image is one solid colour. Call record_probe with that colour as one lowercase word.'}, {type: 'image_url', image_url: {url: 'data:image/png;base64,' + solidPng(32, [220, 20, 20]).toString('base64')}}]);
  if (!tiersOnly) {
    await adminApi('/settings/models', {...roles, triage: limited}, 'PUT');
    for (let i = 0; i < 3; i++) await ask('rate-limited-primary-' + i, limited, 'Call record_probe with value READY.');
  }
} catch (e) {
  status = 'failed';
  results.push({error: String(e)});
} finally {
  await adminApi('/settings/models', roles, 'PUT');
  await db.query('UPDATE model_tokens SET revoked=true WHERE job_id=$1', [jobId]);
  await db.query("UPDATE jobs SET status=$2,result=$3,updated_at=now() WHERE id=$1", [jobId, status, {summary: 'B1 live failover exercise', results}]);
  const usage = (await db.query('SELECT model,status,outcome,tier,attempt,actual_usd FROM model_usage WHERE job_id=$1 ORDER BY created_at', [jobId])).rows;
  fs.mkdirSync(path.dirname(out), {recursive: true});
  fs.writeFileSync(out, JSON.stringify({time: new Date().toISOString(), jobId, limitedModel: limited, rolesRestored: true, results, modelUsage: usage}, null, 2));
  await db.end();
}

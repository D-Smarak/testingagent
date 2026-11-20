// A2 live suite against the isolated local NepoLive stack: queue jobs, wait, write a summary.
import fs from 'node:fs';
import path from 'node:path';
import {adminApi} from '../admin.ts';
import {state} from '../../packages/worker/src/runtime.ts';

const projectId = process.argv[2];
// Optional custom plan (argv[3], JSON array of [engine, targetId, input]) and report name (argv[4]).
const custom = process.argv[3] ? (JSON.parse(process.argv[3]) as [string, string | undefined, Record<string, unknown>][]) : undefined;
const reportName = process.argv[4] ?? 'live-suite.json';
const plan: [string, string | undefined, Record<string, unknown>][] = custom ?? [
  ['web', 'admin-web', {}],
  ['api-authz', 'backend-api', {}],
  ['infra-security', 'backend-api', {}],
  ['ws-auth', 'backend-api', {}],
  ['api-fuzz', 'backend-api', {}],
  ['repo-secrets', 'backend-api', {}],
  ['image-scan', 'backend-api', {}],
];
const jobs = [];
for (const [engine, targetId, input] of plan) jobs.push(await adminApi('/jobs', {projectId, engine, environment: 'local', ...(targetId ? {targetId} : {}), input, maxAttempts: 1}));
const results: any[] = [];
for (const job of jobs) {
  let j;
  for (;;) {
    j = await adminApi('/jobs/' + job.id).catch(() => ({status: 'running'}));
    if (!['queued', 'running'].includes(j.status)) break;
    await new Promise(r => setTimeout(r, 5000));
  }
  const failed = (j.assertions || []).filter((a: any) => a.status === 'failed');
  const byClass: Record<string, number> = {};
  for (const a of failed) byClass[a.details.probe.defectClass] = (byClass[a.details.probe.defectClass] || 0) + 1;
  results.push({engine: j.engine, jobId: j.id, status: j.status, summary: j.result?.summary, failedByClass: byClass, details: {missingAccounts: j.result?.details?.missingAccounts, notes: j.result?.details?.notes}});
  console.log(JSON.stringify(results.at(-1)));
}
const out = path.join(state, 'reports/phase-a/A2');
fs.mkdirSync(out, {recursive: true});
fs.writeFileSync(path.join(out, reportName), JSON.stringify({time: new Date().toISOString(), projectId, results}, null, 2));

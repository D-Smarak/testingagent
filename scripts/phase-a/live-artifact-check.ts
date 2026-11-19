// Live A1 check: stream large artifacts through the real coordinator container (mem_limit 384 MiB).
// A 400 MiB body with a deliberately wrong checksum is fully streamed then rejected, leaving nothing stored;
// a 64 MiB valid artifact (above the old 40 MiB limit) is stored. The container must not restart or OOM.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {Readable} from 'node:stream';
import {adminApi, server} from '../admin.ts';
import {digest} from '../../apps/coordinator/src/config.ts';
import {db} from '../../apps/coordinator/src/db.ts';
import {state} from '../../packages/worker/src/runtime.ts';

const inspect = () => JSON.parse(spawnSync('podman', ['inspect', 'testingagent-coordinator-1', '--format', '{{json .State}}']).stdout.toString());
const block = crypto.randomBytes(1024 * 1024);
function* body(size: number) {
  for (let sent = 0; sent < size; sent += block.length) yield block.subarray(0, Math.min(block.length, size - sent));
}
const sha = (size: number) => {
  const h = crypto.createHash('sha256');
  for (const c of body(size)) h.update(c);
  return h.digest('hex');
};
const report: any = {time: new Date().toISOString()};
const workerId = crypto.randomUUID(), token = crypto.randomBytes(32).toString('hex'), jobId = crypto.randomUUID();
try {
  const project = await adminApi('/projects', {name: 'phase-a-a1-artifact-probe', baseUrl: 'http://127.0.0.1:9', repairPolicy: 'report'});
  await db.query('INSERT INTO workers(id,name,token_hash,capabilities) VALUES($1,$2,$3,$4)', [workerId, 'phase-a-artifact-probe', digest(token), {engines: ['artifact_probe']}]);
  await db.query("INSERT INTO jobs(id,project_id,engine,input,max_attempts) VALUES($1,$2,'artifact_probe','{}',1)", [jobId, project.id]);
  const leased: any = await (await fetch(server + '/api/v1/worker/lease', {method: 'POST', headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'}, body: '{}'})).json();
  if (leased.job?.id !== jobId) throw Error('Probe job was not leased');
  const before = inspect();
  const send = async (name: string, size: number, sha256: string) => {
    const started = Date.now();
    const r = await fetch(`${server}/api/v1/jobs/${jobId}/artifacts`, {
      method: 'POST',
      headers: {authorization: 'Bearer ' + token, 'x-job-fence': leased.job.fence, 'content-type': 'application/octet-stream', 'content-length': String(size), 'x-artifact-size': String(size), 'x-artifact-name': name, 'x-artifact-mime': 'application/octet-stream', 'x-artifact-sha256': sha256},
      body: Readable.toWeb(Readable.from(body(size))) as any,
      duplex: 'half',
    } as RequestInit);
    return {status: r.status, body: await r.json(), seconds: (Date.now() - started) / 1000};
  };
  report.mismatch400MiB = await send('stream-probe-mismatch.bin', 400 * 1024 ** 2, 'e'.repeat(64));
  report.valid64MiB = await send('stream-probe-64mib.bin', 64 * 1024 ** 2, sha(64 * 1024 ** 2));
  const after = inspect();
  report.container = {startedAtUnchanged: before.StartedAt === after.StartedAt, oomKilled: after.OOMKilled, running: after.Running, memoryLimitMiB: 384};
  report.status =
    report.mismatch400MiB.status === 400 && /checksum/.test(report.mismatch400MiB.body.error) && report.valid64MiB.status === 200 && report.valid64MiB.body.status === 'available' &&
    report.container.startedAtUnchanged && !after.OOMKilled && after.Running ? 'pass' : 'fail';
  await fetch(server + '/api/v1/worker/result', {method: 'POST', headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'}, body: JSON.stringify({jobId, fence: leased.job.fence, result: {status: 'passed', summary: 'Phase A streaming probe', evidence: []}})});
} catch (e) {
  report.status = 'fail';
  report.error = String(e);
} finally {
  await db.query('UPDATE workers SET revoked=true WHERE id=$1', [workerId]);
  await db.end();
}
fs.mkdirSync(path.join(state, 'reports/phase-a/A1'), {recursive: true});
fs.writeFileSync(path.join(state, 'reports/phase-a/A1/live-artifact-check.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
if (report.status !== 'pass') process.exitCode = 1;

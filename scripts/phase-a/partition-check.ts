// Live A1 check: real worker, real coordinator. While a job's container side effect runs, the coordinator
// becomes unreachable. The worker's local monotonic watchdog must stop the side effect BEFORE the lease the
// coordinator recorded expires (lease_until), without any message from the coordinator.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {adminApi, server} from '../admin.ts';
import {db} from '../../apps/coordinator/src/db.ts';
import {run, state} from '../../packages/worker/src/runtime.ts';

const marker = 'ta-partition-probe-' + crypto.randomUUID().slice(0, 8);
const report: any = {time: new Date().toISOString(), marker};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const probeRunning = async () => (await run('podman', ['ps', '--no-trunc', '--format', '{{.Command}}'], {timeout: 10000})).stdout.includes(marker);
let stopped = false;
try {
  const project = await adminApi('/projects', {name: 'phase-a-a1-partition-probe', sourcePath: path.join(state, 'pilots/web'), testCommand: ['node', '-e', `/* ${marker} */ setTimeout(()=>console.log("done"),150000)`], repairPolicy: 'report'});
  const job = await adminApi('/jobs', {projectId: project.id, engine: 'command', maxAttempts: 1});
  report.jobId = job.id;
  for (let i = 0; i < 60 && !(await probeRunning()); i++) await sleep(1000);
  if (!(await probeRunning())) throw Error('Probe side effect never started');
  await sleep(3000);
  const t0 = Date.now();
  await run('podman', ['stop', '--time', '5', 'testingagent-coordinator-1'], {timeout: 30000});
  stopped = true;
  const leaseUntil = new Date((await db.query('SELECT lease_until FROM jobs WHERE id=$1', [job.id])).rows[0].lease_until).getTime();
  report.coordinatorStoppedAt = new Date(t0).toISOString();
  report.coordinatorLeaseUntil = new Date(leaseUntil).toISOString();
  let gone: number | null = null;
  while (Date.now() < leaseUntil + 20000) {
    if (!(await probeRunning())) {
      gone = Date.now();
      break;
    }
    await sleep(1000);
  }
  report.sideEffectStoppedAt = gone ? new Date(gone).toISOString() : null;
  report.stoppedSecondsAfterPartition = gone ? (gone - t0) / 1000 : null;
  report.marginBeforeLeaseExpirySeconds = gone ? (leaseUntil - gone) / 1000 : null;
  await run('podman', ['start', 'testingagent-coordinator-1'], {timeout: 30000});
  stopped = false;
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(server + '/health')).ok) break;
    } catch {}
    await sleep(1000);
  }
  let final: any;
  for (let i = 0; i < 90; i++) {
    final = await adminApi('/jobs/' + job.id);
    if (!['running', 'queued'].includes(final.status)) break;
    await sleep(1000);
  }
  report.finalStatus = final.status;
  report.events = final.events.map((e: any) => e.kind);
  const workerLog = fs.readFileSync(path.join(state, 'logs/worker.log'), 'utf8');
  report.workerLoggedLocalExpiry = workerLog.split('\n').some(l => l.includes(job.id) && /Local lease deadline/.test(l));
  report.status = gone !== null && gone < leaseUntil && report.workerLoggedLocalExpiry ? 'pass' : 'fail';
} catch (e) {
  report.status = 'fail';
  report.error = String(e);
} finally {
  if (stopped) await run('podman', ['start', 'testingagent-coordinator-1'], {timeout: 30000});
  await db.end();
}
fs.mkdirSync(path.join(state, 'reports/phase-a/A1'), {recursive: true});
fs.writeFileSync(path.join(state, 'reports/phase-a/A1/partition-check.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
if (report.status !== 'pass') process.exitCode = 1;

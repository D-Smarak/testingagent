import fs from 'node:fs';
import path from 'node:path';
import {state, api, upload, credentials, evidenceDir, safeText, logEvidence, evidence, setAttempt, clearAttempt, run, adb} from './runtime.ts';
import {androidDevices} from './android/adb.ts';
import {assertJobPolicy} from './android/policy.ts';
import {ENGINE_REGISTRY, ENGINES, admitJob} from './engines/index.ts';
import {LeaseExpiredError, LeaseGuard, startWatchdog} from './lease.ts';
import {flushSpool} from './spool.ts';
import {ENGINE_POLICY, type EngineResult} from '../../contracts/src/index.ts';
import {captureCorrelatedLogs} from './shared/logs.ts';

let stopping = false;
let active: {job: any; abort: AbortController; guard: LeaseGuard} | null = null;
const capabilities = {engines: Object.keys(ENGINE_REGISTRY), platform: process.platform, architecture: process.arch, version: '0.2.0-phase-a'};

/** Heartbeat renews the coordinator lease; only a successful response moves the local deadline (from request send time). */
async function heartbeat() {
  const started = performance.now();
  const devices = await androidDevices().catch(() => []);
  const current = active;
  const sentAt = performance.now();
  // Slow or failing heartbeats are what expire leases under host load: make them visible with timings.
  const log = (outcome: string) => {
    const deviceMs = Math.round(sentAt - started), apiMs = Math.round(performance.now() - sentAt);
    if (outcome !== 'ok' || deviceMs + apiMs > 5000) console.error(new Date().toISOString(), `Heartbeat ${outcome}: devices ${deviceMs} ms, api ${apiMs} ms, lease remaining ${current ? Math.round(current.guard.remainingMs()) : '-'} ms`);
  };
  let r: any;
  try {
    r = await api('/api/v1/worker/heartbeat', {capabilities, devices, jobId: current?.job.id, fence: current?.job.fence});
  } catch (e) {
    log('failed (' + safeText(String((e as any)?.cause ?? e)).slice(0, 120) + ')');
    throw e;
  }
  log(!current ? 'ok' : r.jobActive === false ? 'job-inactive' : r.leaseSeconds ? 'ok' : 'no-lease-seconds');
  if (!current) return;
  if (r.jobActive === false) current.abort.abort(Error('Coordinator reports the job is no longer active'));
  else if (r.leaseSeconds) current.guard.renewed(sentAt, r.leaseSeconds);
}

async function execute(job: any, leaseSentAt: number) {
  const abort = new AbortController();
  const guard = new LeaseGuard(leaseSentAt, job.leaseSeconds || 90);
  const stopWatchdog = startWatchdog(guard, abort);
  active = {job, abort, guard};
  setAttempt(job.id, job.fence);
  const dir = evidenceDir(job.id);
  let result: EngineResult;
  try {
    assertJobPolicy(job);
    await api(`/api/v1/jobs/${job.id}/events`, {kind: 'started', data: {engine: job.engine}}, job);
    const engine = admitJob(ENGINES, job);
    result = await engine.run(job, abort.signal, {guard});
    // A killed subprocess makes engines return normally; an aborted attempt is never a product outcome.
    if (abort.signal.aborted) throw abort.signal.reason ?? Error('Job aborted');
  } catch (e: any) {
    const leaseExpired = abort.signal.reason instanceof LeaseExpiredError || e instanceof LeaseExpiredError;
    let disconnected = false;
    if (job.device_id && !leaseExpired) {
      try {
        const r = await run(adb, ['-s', job.device_id, 'get-state'], {timeout: 5000});
        disconnected = r.code !== 0 || r.stdout.trim() !== 'device';
      } catch {
        disconnected = true;
      }
    }
    const files = fs.readdirSync(dir).filter(n => /\.(log|patch|png|zip)$/.test(n));
    result = {
      status: abort.signal.aborted || disconnected || e?.policyBlocked || e?.deviceUnavailable ? 'blocked' : 'failed',
      summary: safeText(String(e)).slice(0, 500),
      evidence: [await logEvidence(dir, 'exception.txt', String(e)), ...(await Promise.all(files.map(n => evidence(path.join(dir, n)))))],
      details: {exception: true, cancelled: abort.signal.aborted && !leaseExpired, localLeaseExpired: leaseExpired, policyBlocked: !!e?.policyBlocked, deviceUnavailable: !!e?.deviceUnavailable, interrupted: disconnected, recoverableDevice: disconnected},
    };
  } finally {
    stopWatchdog();
  }
  // Backend logs rotate quickly (a schema fetch alone can evict them), so the lines carrying this job's run id are
  // captured as durable evidence now, while they exist. Model-class engines send no target traffic of their own.
  if (job.environment?.config?.logs && (ENGINE_POLICY as Record<string, string>)[job.engine] !== 'model') {
    try {
      const logs = await captureCorrelatedLogs(job.environment, job.id, dir, {since: '6h'});
      if (logs?.lines) result.evidence.push(await evidence(logs.file));
      result.details = {...result.details, correlatedLogLines: logs?.lines ?? 0};
    } catch (e) {
      console.error('Correlated log capture failed:', safeText(String(e)).slice(0, 200));
    }
  }
  const pending: any[] = [];
  for (const item of result.evidence) {
    if (!item.path) continue;
    try {
      const record = await upload(job, item);
      item.id = record.id;
      item.status = 'available';
    } catch {
      item.status = 'pending';
      pending.push(item);
    }
  }
  const finalize = pending.length > 0 && result.status === 'passed';
  const candidate = finalize ? JSON.parse(JSON.stringify(result)) : undefined;
  if (pending.length) fs.writeFileSync(path.join(dir, 'pending.json'), JSON.stringify({job: {id: job.id, fence: job.fence}, evidence: pending, finalize}, null, 2), {mode: 0o600});
  if (pending.length && result.status === 'passed') {
    result.status = 'blocked';
    result.summary = 'Verification finished but evidence uploads are pending; retry after storage recovery';
    result.details = {...result.details, verified: false, evidencePending: true, verificationCandidate: candidate};
  }
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
  try {
    await api('/api/v1/worker/result', {jobId: job.id, fence: job.fence, result});
  } catch (e) {
    console.error('Result acknowledgement failed; lease reconciliation will preserve job state:', safeText(String(e)));
  }
  console.log(new Date().toISOString(), job.engine, job.id, result.status, result.summary);
  clearAttempt(job.id);
  active = null;
}

process.on('SIGTERM', () => {
  stopping = true;
  active?.abort.abort(Error('Worker stopping'));
});
process.on('SIGINT', () => {
  stopping = true;
  active?.abort.abort(Error('Worker stopping'));
});
fs.mkdirSync(state, {recursive: true});
credentials();
fs.writeFileSync(path.join(state, 'worker.pid'), String(process.pid));
console.log('TestingAgent worker started; outbound polling only');
const timer = setInterval(() => heartbeat().catch(e => console.error(new Date().toISOString(), 'Heartbeat:', safeText(String(e?.cause ?? e)))), 15000);
timer.unref();
while (!stopping) {
  try {
    await heartbeat();
    await flushSpool();
    const sentAt = performance.now();
    const {job} = await api('/api/v1/worker/lease', {});
    if (job) await execute(job, sentAt);
    else await new Promise(r => setTimeout(r, 2000));
  } catch (e) {
    console.error(new Date().toISOString(), 'Worker reconnect:', safeText(String((e as any)?.cause ?? e)));
    await new Promise(r => setTimeout(r, 5000));
  }
}
clearInterval(timer);

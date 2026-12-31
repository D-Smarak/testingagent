import fs from 'node:fs';
import path from 'node:path';
import {state, api, upload, credentials, evidenceDir, safeText, logEvidence, evidence, setAttempt, clearAttempt} from './runtime.ts';
import {DeviceTracker, deviceSerialGone} from './android/adb.ts';
import {iosDevices} from './ios/devices.ts';
import {assertJobPolicy} from './android/policy.ts';
import {ENGINES, admitJob} from './engines/index.ts';
import {registerWorkerScenarioDrivers} from './engines/scenario/android-driver.ts';
import {LeaseExpiredError, LeaseGuard, startWatchdog} from './lease.ts';
import {flushSpool} from './spool.ts';
import {DEVICE_JOB_CONCURRENCY_ENV, LANES, isDeviceJob, jobDeviceIds, mustWaitFor, nextHeavyLease, parseDeviceJobConcurrency, readsEnvironmentLogs,
  type EngineResult, type HeldSlot, type Lane} from '../../contracts/src/index.ts';
import {workerConfig} from './config.ts';
import {chatLoop} from './chat.ts';
import {appBuildCorrelation, captureCorrelatedLogs} from './shared/logs.ts';
import {redactJson, redactSecretValuesDeep} from './shared/redact.ts';
import {TargetClient} from './shared/http-client.ts';
import {workerCapabilities} from './capabilities.ts';
import {availableMemoryBytes} from './platform/memory.ts';
import {prepareTestType} from './shared/fixture-reset.ts';
import {errorSite, errorTrace, exceptionOutcome} from './shared/error-class.ts';
import {AvdKeeper, parseAvdKeep} from './android/avd-keep.ts';
import {avdBootingPid, avdStart, runningAvds} from './android/avd.ts';

let stopping = false;
/**
 * Running jobs by job id. Lanes: `heavy` (device, builds, SDKs, containers, source) and `light` (browser, HTTP, model
 * analysis), one job each; with D-42 device slots (`TESTINGAGENT_DEVICE_JOB_CONCURRENCY` > 1) the heavy lane may hold
 * one device job per device at once, never beside a host-heavy job.
 */
const active = new Map<string, {job: any; abort: AbortController; guard: LeaseGuard}>();
const DEVICE_JOB_CONCURRENCY = parseDeviceJobConcurrency(process.env[DEVICE_JOB_CONCURRENCY_ENV]);
const capabilities = workerCapabilities();
// W10 X8: device adapters for same-worker `mobile-scenario` jobs (Android; iOS roles run cross-worker).
registerWorkerScenarioDrivers();
/** Memory admission per lane (MiB of available memory before a new job is leased). */
const ADMIT_MIB: Record<Lane, number> = {heavy: Number(process.env.TESTINGAGENT_HEAVY_MIN_MIB || 4096), light: Number(process.env.TESTINGAGENT_LIGHT_MIN_MIB || 1536)};
/** Engines that talk to the target environment: a declared health path is checked first (down ⇒ blocked, not a product failure). */
const TARGET_ENGINES = new Set(['web', 'web-compare', 'api-contract', 'api-authz', 'api-coverage', 'api-oracles', 'api-fuzz', 'api-race', 'api-scenario', 'api-security', 'infra-security', 'ws-auth', 'ws-scenario', 'mobile-flow', 'mobile-explore', 'load', 'fault-injection', 'operations']);

/**
 * M9 dispatch mode. `longpoll` (default): the lease request waits on the coordinator's LISTEN/NOTIFY bus (up to
 * `TESTINGAGENT_LEASE_WAIT_MS`, 25 s) and device discovery runs in a background tracker. `poll`: the exact M8 loop
 * (heartbeat with synchronous `adb devices` + spool flush before every lease, 2 s sleep when idle), kept as the A/B arm.
 */
const DISPATCH = process.env.TESTINGAGENT_DISPATCH === 'poll' ? 'poll' : 'longpoll';
const LEASE_WAIT_MS = Math.max(1000, Math.min(25_000, Number(process.env.TESTINGAGENT_LEASE_WAIT_MS || 25_000)));
const tracker = new DeviceTracker();
if (DISPATCH === 'longpoll') tracker.start();

/** Heartbeat renews the coordinator lease; only a successful response moves the local deadline (from request send time). */
async function heartbeat() {
  const started = performance.now();
  const android = DISPATCH === 'poll' ? await tracker.refresh().catch(() => []) : await tracker.current().catch(() => []);
  const ios = await iosDevices().catch(() => []);
  const devices = [...android, ...ios];
  const current = [...active.values()];
  const sentAt = performance.now();
  // Slow or failing heartbeats are what expire leases under host load: make them visible with timings.
  const log = (outcome: string) => {
    const deviceMs = Math.round(sentAt - started), apiMs = Math.round(performance.now() - sentAt);
    if (outcome !== 'ok' || deviceMs + apiMs > 5000) console.error(new Date().toISOString(), `Heartbeat ${outcome}: devices ${deviceMs} ms, api ${apiMs} ms, lease remaining ${current.map(c => Math.round(c.guard.remainingMs())).join('/') || '-'} ms`);
  };
  let r: any;
  try {
    lastHeartbeat = Date.now();
    r = await api('/api/v1/worker/heartbeat', {capabilities, devices, jobs: current.map(c => ({jobId: c.job.id, fence: c.job.fence}))});
  } catch (e) {
    log('failed (' + safeText(String((e as any)?.cause ?? e)).slice(0, 120) + ')');
    throw e;
  }
  log(current.some(c => r.jobs?.[c.job.id]?.active === false) ? 'job-inactive' : 'ok');
  for (const c of current) {
    const state = r.jobs?.[c.job.id];
    if (state?.active === false) c.abort.abort(Error('Coordinator reports the job is no longer active'));
    else if (state?.leaseSeconds) c.guard.renewed(sentAt, state.leaseSeconds);
  }
}

/** Worker-side target precheck (the coordinator container cannot reach host-loopback targets). */
async function targetDown(job: any, signal: AbortSignal) {
  const env = job.environment;
  if (!env?.config?.healthPath || !TARGET_ENGINES.has(job.engine)) return undefined;
  try {
    const r = await new TargetClient(env.config.origin, job, {signal}).request('GET', env.config.healthPath, {timeoutMs: 10_000});
    return r.status >= 200 && r.status < 400 ? false : `health ${env.config.healthPath} answered HTTP ${r.status}`;
  } catch (e: any) {
    if (signal.aborted) throw e;
    return `health ${env.config.healthPath} unreachable: ${safeText(String(e?.cause?.code ?? e?.message ?? e)).slice(0, 120)}`;
  }
}

/**
 * `waitBefore` (device slots only): the job is held and its lease renewed by the heartbeat, but nothing touches a device
 * until the jobs it must not run beside have finished (an older coordinator that ignores `deviceOnly` / `busyDevices`).
 */
async function execute(job: any, leaseSentAt: number, lane: Lane, waitBefore?: Promise<unknown>) {
  const abort = new AbortController();
  const guard = new LeaseGuard(leaseSentAt, job.leaseSeconds || 90);
  const stopWatchdog = startWatchdog(guard, abort);
  active.set(job.id, {job, abort, guard});
  setAttempt(job.id, job.fence);
  let startedAtMs = Date.now();
  try {
    const dir = evidenceDir(job.id);
    let result: EngineResult;
    try {
      if (waitBefore) {
        await Promise.race([waitBefore, new Promise((_, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason ?? Error('Job aborted')), {once: true}))]);
        startedAtMs = Date.now();
      }
      assertJobPolicy(job);
      await api(`/api/v1/jobs/${job.id}/events`, {kind: 'started', data: {engine: job.engine}}, job);
      const engine = admitJob(ENGINES, job);
      const down = await targetDown(job, abort.signal);
      if (down) result = {status: 'blocked', summary: 'Target unavailable; job not run: ' + down, evidence: [], details: {targetDown: true, targetChecked: true}};
      else {
        const unprepared = await prepareTestType(job, abort.signal);
        result = unprepared ? {status: 'blocked', summary: unprepared, evidence: [], details: {fixtureFailed: true}} : await engine.run(job, abort.signal, {guard});
        if (down === false) result.details = {...result.details, targetChecked: true};
      }
      // A killed subprocess makes engines return normally; an aborted attempt is never a product outcome.
      if (abort.signal.aborted) throw abort.signal.reason ?? Error('Job aborted');
    } catch (e: any) {
      const leaseExpired = abort.signal.reason instanceof LeaseExpiredError || e instanceof LeaseExpiredError;
      let disconnected = false;
      if (job.device_id && !String(job.device_id).startsWith('ios:') && !leaseExpired) {
        disconnected = await deviceSerialGone(job.device_id);
        if (disconnected) tracker.invalidate();
      }
      const files = fs.readdirSync(dir).filter(n => /\.(log|patch|png|zip)$/.test(n) ||
        (job.engine === 'investigate' && n === 'investigation-probes.json') || (job.engine === 'ws-scenario' && n === 'ws-scenario.json'));
      // An unambiguously infrastructural throw (see shared/error-class.ts) is blocked with an errorClass, never a product
      // failure; any other exception stays `failed` exactly as before.
      const outcome = exceptionOutcome(e, abort.signal.aborted || disconnected || !!e?.policyBlocked || !!e?.deviceUnavailable);
      result = {
        status: outcome.status,
        summary: safeText(String(e)).slice(0, 500),
        evidence: [await logEvidence(dir, 'exception.txt', [String(e), ...errorTrace(e)].join('\n')), ...(await Promise.all(files.map(n => evidence(path.join(dir, n)))))],
        details: {exception: true, cancelled: abort.signal.aborted && !leaseExpired, localLeaseExpired: leaseExpired, policyBlocked: !!e?.policyBlocked, deviceUnavailable: !!e?.deviceUnavailable, interrupted: disconnected, recoverableDevice: disconnected,
          ...(outcome.errorClass ? {errorClass: outcome.errorClass} : {}),
          // D-42: where in TestingAgent's own code it threw (fingerprint of the self-reported issue; no user data).
          ...(errorSite(e) ? {errorSite: errorSite(e)} : {})},
      };
    } finally {
      stopWatchdog();
    }
    // Backend logs rotate quickly (a schema fetch alone can evict them), so the lines carrying this job's run id are
    // captured as durable evidence now, while they exist. Skip on aborted/lease-expired attempts so teardown stays fast.
    const logHost = job.environment?.config?.hostSite;
    if (!abort.signal.aborted && job.environment?.config?.logs?.kind === 'container' && readsEnvironmentLogs(job.engine) && logHost && workerConfig.site !== logHost) {
      // Only the environment's host can read its containers; say so instead of reporting 0 lines.
      // The window lets the coordinator's `log-correlate` follow-up read the right logs on the host site.
      const endedAtMs = Date.now();
      const build = appBuildCorrelation(job, startedAtMs, endedAtMs);
      result.details = {...result.details, correlatedLogStatus: 'remote-host', correlatedLogLines: 0, correlatedLogHost: logHost,
        correlatedLogWindow: {startIso: new Date(startedAtMs).toISOString(), endIso: new Date(endedAtMs).toISOString()},
        ...(build ? {correlatedLogBuildRunId: build.runId} : {})};
    } else if (!abort.signal.aborted && job.environment?.config?.logs && readsEnvironmentLogs(job.engine)) {
      try {
        // A mobile app sends its BUILD job's run id; those lines count only inside this job's window, marked as build-scoped.
        const build = appBuildCorrelation(job, startedAtMs, Date.now());
        const logs = await captureCorrelatedLogs(job.environment, job.id, dir, {since: '6h', signal: AbortSignal.timeout(30_000), build});
        if (logs?.lines) result.evidence.push(await evidence(logs.file));
        // `unavailable` (a container could not be read) is recorded explicitly so 0 lines is never read as an all-clear.
        result.details = {...result.details, correlatedLogLines: logs?.lines ?? 0, correlatedLogStatus: logs?.status ?? 'not-configured',
          ...(logs?.failures.length ? {correlatedLogFailures: logs.failures} : {}),
          ...(build ? {correlatedLogMatchedBy: logs?.matchedBy ?? 'none', correlatedLogJobLines: logs?.jobLines ?? 0,
            correlatedLogBuildLines: logs?.buildLines ?? 0, correlatedLogBuildRunId: build.runId} : {})};
      } catch (e: any) {
        console.error('Correlated log capture failed:', safeText(String(e)).slice(0, 200));
        result.details = {...result.details, correlatedLogStatus: 'unavailable',
          correlatedLogFailures: [{container: '*', reason: `capture failed (${String(e?.code ?? e?.name ?? 'Error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40)})`}]};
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
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(redactJson(result), null, 2), {mode: 0o600});
    try {
      await api('/api/v1/worker/result', {jobId: job.id, fence: job.fence, result: redactSecretValuesDeep(result)});
    } catch (e) {
      console.error('Result acknowledgement failed; lease reconciliation will preserve job state:', safeText(String(e)));
    }
    console.log(new Date().toISOString(), job.engine, job.id, result.status, result.summary);
    if (typeof result.details?.learnedThisRun === 'string') console.log(new Date().toISOString(), job.engine, job.id, safeText(result.details.learnedThisRun));
  } finally {
    stopWatchdog();
    clearAttempt(job.id);
    active.delete(job.id);
    if (job.device_id) tracker.invalidate();
  }
}

const stopSignal = new AbortController();
for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(sig, () => {
    stopping = true;
    stopSignal.abort();
    tracker.stop();
    for (const c of active.values()) c.abort.abort(Error('Worker stopping'));
  });
fs.mkdirSync(state, {recursive: true});
credentials();
fs.writeFileSync(path.join(state, 'worker.pid'), String(process.pid));
console.log(`TestingAgent worker started; outbound only (dispatch ${DISPATCH}${DISPATCH === 'longpoll' ? `, wait ${LEASE_WAIT_MS} ms` : ''}${DEVICE_JOB_CONCURRENCY > 1 ? `, ${DEVICE_JOB_CONCURRENCY} device job slots` : ''})`);
// W11 self-care: emulator keep-alive (TESTINGAGENT_AVD_KEEP, mac-lab only). Runs beside the heartbeat, never blocks it.
const avdKeepConfig = parseAvdKeep(process.env.TESTINGAGENT_AVD_KEEP, process.env.TESTINGAGENT_SITE || workerConfig.site, process.env.TESTINGAGENT_AVD_MAX_RUNNING);
const avdKeepLog = (line: string) => console.error(new Date().toISOString(), safeText(line));
for (const error of avdKeepConfig.errors) avdKeepLog('avd-keep config: ' + error);
if (avdKeepConfig.enabled) avdKeepLog('avd-keep on: ' + avdKeepConfig.entries.map(e => `${e.name}:${e.port}`).join(','));
const avdKeeper = avdKeepConfig.enabled ? new AvdKeeper(avdKeepConfig, {running: runningAvds, bootingPid: avdBootingPid,
  start: (name, port) => avdStart(name, undefined, port), now: Date.now, log: avdKeepLog}) : undefined;
const timer = setInterval(() => {
  heartbeat().catch(e => console.error(new Date().toISOString(), 'Heartbeat:', safeText(String(e?.cause ?? e))));
  if (!stopping) avdKeeper?.tick();
}, 15000);
timer.unref();
let flushInFlight: Promise<void> | null = null;
let lastHeartbeat = 0;
function runSerializedFlush(): Promise<void> {
  if (!flushInFlight) {
    flushInFlight = (async () => {
      // Long-poll mode: the 15 s timer renews leases; a loop heartbeat is only sent when that timer has fallen behind.
      if (DISPATCH === 'poll' || Date.now() - lastHeartbeat > 15_000) await heartbeat();
      await flushSpool();
    })().finally(() => {
      flushInFlight = null;
    });
  }
  return flushInFlight;
}
/** Memory admission before a new lease (unchanged rule); returns false after waiting when memory is short. */
const slotAdmissionLogged: Partial<Record<Lane, boolean>> = {};
async function admitted(lane: Lane, wake?: Promise<unknown>) {
  const availableMiB = availableMemoryBytes() / 1024 / 1024;
  if (availableMiB < ADMIT_MIB[lane]) {
    if (!slotAdmissionLogged[lane]) console.error(new Date().toISOString(), `Lane ${lane}: ${Math.round(availableMiB)} MiB available < ${ADMIT_MIB[lane]} MiB; postponing new jobs`);
    slotAdmissionLogged[lane] = true;
    await Promise.race([new Promise(r => setTimeout(r, 15000)), ...(wake ? [wake] : [])]);
    return false;
  }
  slotAdmissionLogged[lane] = false;
  return true;
}

/**
 * D-42 heavy lane with device slots (concurrency > 1). One dispatcher leases one job at a time: with nothing running it
 * asks for any heavy job (exactly the old request); with device jobs running and a slot free it asks only for another
 * device job on a device not in use (`deviceOnly`, `busyDevices`); with a host-heavy job running or every slot full it
 * waits for a job to finish. A device stays busy until its job's `execute` has fully returned (teardown included).
 */
async function heavySlotsLoop(concurrency: number) {
  const lane: Lane = 'heavy';
  const running = new Map<string, {held: HeldSlot; done: Promise<void>}>();
  const anyDone = () => Promise.race([...running.values()].map(r => r.done));
  while (!stopping) {
    try {
      const plan = nextHeavyLease([...running.values()].map(r => r.held), concurrency);
      if (!plan.lease) {
        await anyDone();
        continue;
      }
      await runSerializedFlush();
      if (!(await admitted(lane, running.size ? anyDone() : undefined))) continue;
      const sentAt = performance.now();
      const body = {lane, ...(plan.deviceOnly ? {deviceOnly: true, busyDevices: plan.busyDevices} : {})};
      const {job} = DISPATCH === 'poll'
        ? await api('/api/v1/worker/lease', body)
        : await api('/api/v1/worker/lease', {...body, waitMs: LEASE_WAIT_MS}, undefined, undefined, {timeoutMs: LEASE_WAIT_MS + 15_000, signal: stopSignal.signal});
      if (!job) {
        if (DISPATCH === 'poll') await Promise.race([new Promise(r => setTimeout(r, 2000)), ...(running.size ? [anyDone()] : [])]);
        continue;
      }
      const held: HeldSlot = {jobId: job.id, device: isDeviceJob(job), deviceIds: jobDeviceIds(job)};
      // Fail closed even if the coordinator ignored the slot fields: never beside a host-heavy job, never on a busy device.
      const waitIds = mustWaitFor(job, [...running.values()].map(r => r.held));
      const waitBefore = waitIds.length ? Promise.all(waitIds.map(id => running.get(id)!.done)) : undefined;
      if (waitIds.length) console.error(new Date().toISOString(), `Heavy slot: job ${job.id} waits for ${waitIds.join(', ')} (device or host-heavy conflict)`);
      const done = execute(job, sentAt, lane, waitBefore)
        .catch(e => console.error(new Date().toISOString(), 'Heavy slot job failed:', safeText(String(e))))
        .finally(() => running.delete(job.id));
      running.set(job.id, {held, done});
    } catch (e) {
      if (stopping) break;
      console.error(new Date().toISOString(), `Worker ${lane} lane reconnect:`, safeText(String((e as any)?.cause ?? e)));
      await new Promise(r => setTimeout(r, 5000));
    }
  }
  await Promise.all([...running.values()].map(r => r.done));
}

async function laneLoop(lane: Lane) {
  if (lane === 'heavy' && DEVICE_JOB_CONCURRENCY > 1) return heavySlotsLoop(DEVICE_JOB_CONCURRENCY);
  let admissionLogged = false;
  while (!stopping) {
    try {
      await runSerializedFlush();
      const availableMiB = availableMemoryBytes() / 1024 / 1024;
      if (availableMiB < ADMIT_MIB[lane]) {
        if (!admissionLogged) console.error(new Date().toISOString(), `Lane ${lane}: ${Math.round(availableMiB)} MiB available < ${ADMIT_MIB[lane]} MiB; postponing new jobs`);
        admissionLogged = true;
        await new Promise(r => setTimeout(r, 15000));
        continue;
      }
      admissionLogged = false;
      const sentAt = performance.now();
      if (DISPATCH === 'poll') {
        const {job} = await api('/api/v1/worker/lease', {lane});
        if (job) await execute(job, sentAt, lane);
        else await new Promise(r => setTimeout(r, 2000));
        continue;
      }
      // Long-poll: the coordinator answers the instant a matching job is queued. A job leased while this request is in
      // flight is executed with the lease deadline measured from the request send time (conservative for the watchdog).
      const {job} = await api('/api/v1/worker/lease', {lane, waitMs: LEASE_WAIT_MS}, undefined, undefined, {timeoutMs: LEASE_WAIT_MS + 15_000, signal: stopSignal.signal});
      if (job) await execute(job, sentAt, lane);
    } catch (e) {
      if (stopping) break;
      console.error(new Date().toISOString(), `Worker ${lane} lane reconnect:`, safeText(String((e as any)?.cause ?? e)));
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}
// Two, so one slow answer does not hold up a second person.
for (let i = 0; i < 2; i++) void chatLoop((url, body, opts) => api(url, body, undefined, undefined, opts), stopSignal.signal, LEASE_WAIT_MS);
await Promise.all(LANES.map(laneLoop));
clearInterval(timer);

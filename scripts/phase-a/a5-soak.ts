// A5 scheduler soak sampler. Usage: tsx scripts/phase-a/a5-soak.ts <hours> [interval-seconds]
// Samples every minute (default): host memory and disk, coordinator/worker resident memory, the TestingAgent
// containers, job/slot/breaker state. At the end it judges the soak:
//   - every sample taken (sampling errors counted, never hidden)
//   - zero false-pass closures (an incident resolved by a job in which the same probe failed or was blocked)
//   - incidents that flapped (resolved and reopened) during the soak
//   - slot outcomes per schedule and job outcomes per engine
// Writes .state/reports/phase-a/A5/soak.json (progressively, so an interrupted soak keeps its samples).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {db} from '../../apps/coordinator/src/db.ts';
import {state} from '../../apps/coordinator/src/config.ts';
import {availableMemoryBytes} from '../../packages/worker/src/platform/memory.ts';

const hours = Number(process.argv[2] ?? 6), every = Number(process.argv[3] ?? 60) * 1000;
const out = path.join(state, 'reports/phase-a/A5/soak.json');
const startedAt = new Date();
const samples: any[] = [];
const dirBytes = (dir: string): number => {
  try {
    return Number(execFileSync('du', ['-sb', dir], {encoding: 'utf8', timeout: 60000}).split('\t')[0]);
  } catch {
    return -1;
  }
};
const pidRss = (pid: number) => {
  try {
    return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], {encoding: 'utf8'}).trim()) * 1024;
  } catch {
    return null;
  }
};

async function sample() {
  const row: any = {at: new Date().toISOString(), elapsedMinutes: Math.round((Date.now() - startedAt.getTime()) / 60000)};
  try {
    row.hostAvailableMiB = Math.round(availableMemoryBytes() / 1048576);
    row.loadAvg1 = os.loadavg()[0];
    const df = execFileSync('df', ['-B1', '--output=avail', state], {encoding: 'utf8'}).split('\n')[1].trim();
    row.diskFreeGiB = Math.round(Number(df) / 1073741824 * 10) / 10;
    row.workerRssMiB = Math.round((pidRss(Number(fs.readFileSync(path.join(state, 'worker.pid'), 'utf8'))) ?? 0) / 1048576);
    const stats = JSON.parse(execFileSync('podman', ['stats', '--no-stream', '--format', 'json'], {encoding: 'utf8', timeout: 30000}));
    row.containers = Object.fromEntries(stats.filter((s: any) => /^testingagent-/.test(s.name)).map((s: any) => [s.name.replace(/^testingagent-|-1$/g, ''), {mem: s.mem_usage?.split(' / ')[0] ?? s.MemUsage, cpu: s.cpu_percent ?? s.CPU}]));
    row.jobs = Object.fromEntries((await db.query(`SELECT status, count(*)::int AS n FROM jobs WHERE created_at >= $1 GROUP BY status`, [startedAt])).rows.map(r => [r.status, r.n]));
    row.running = (await db.query("SELECT engine, lane FROM jobs WHERE status='running'")).rows;
    row.slots = Object.fromEntries((await db.query('SELECT status, count(*)::int AS n FROM schedule_runs WHERE created_at >= $1 GROUP BY status', [startedAt])).rows.map(r => [r.status, r.n]));
    row.openBreakers = (await db.query("SELECT key FROM circuit_breakers WHERE state='open' AND next_probe_at > now()")).rows.map(r => r.key);
    row.openIncidents = (await db.query("SELECT count(*)::int AS n FROM incidents WHERE status NOT IN ('resolved','dismissed')")).rows[0].n;
    if (row.elapsedMinutes % 30 === 0) row.spoolBytes = dirBytes(path.join(state, 'spool'));
  } catch (e) {
    row.error = String((e as Error).message ?? e).slice(0, 300);
  }
  samples.push(row);
}

async function verdict(finished: boolean) {
  const since = startedAt;
  const falsePass = (await db.query(`SELECT i.id, i.title, i.resolved_by_job_id FROM incidents i
      WHERE i.resolved_by_job_id IS NOT NULL AND i.updated_at >= $1
        AND EXISTS (SELECT 1 FROM job_assertions a WHERE a.job_id=i.resolved_by_job_id AND a.probe_key=i.probe_key AND a.status IN ('failed','blocked'))`, [since])).rows;
  const flapping = (await db.query(`SELECT count(*)::int AS n FROM incidents WHERE reopen_count > 0 AND last_seen_at >= $1`, [since])).rows[0].n;
  const resolved = (await db.query(`SELECT count(*)::int AS n FROM incidents WHERE status='resolved' AND updated_at >= $1`, [since])).rows[0].n;
  const created = (await db.query(`SELECT severity, count(*)::int AS n FROM incidents WHERE created_at >= $1 GROUP BY severity`, [since])).rows;
  const slots = (await db.query(`SELECT s.name, r.status, count(*)::int AS n, (array_agg(r.reason ORDER BY r.slot_at DESC) FILTER (WHERE r.reason IS NOT NULL))[1] AS last_reason
      FROM schedule_runs r JOIN schedules s ON s.id=r.schedule_id WHERE r.created_at >= $1 GROUP BY 1,2 ORDER BY 1,2`, [since])).rows;
  const engines = (await db.query(`SELECT engine, status, count(*)::int AS n, round(avg(extract(epoch FROM updated_at-created_at)))::int AS avg_seconds
      FROM jobs WHERE created_at >= $1 GROUP BY 1,2 ORDER BY 1,2`, [since])).rows;
  const models = (await db.query(`SELECT model, outcome, count(*)::int AS n FROM model_usage WHERE created_at >= $1 GROUP BY 1,2 ORDER BY 1,2`, [since])).rows;
  const spend = (await db.query(`SELECT COALESCE(sum(COALESCE(actual_usd,reserved_usd)),0)::float AS usd FROM model_usage WHERE created_at >= $1`, [since])).rows[0].usd;
  const ok = samples.filter(s => !s.error);
  const peak = (k: string) => Math.max(...ok.map(s => Number(s[k] ?? 0)));
  const low = (k: string) => Math.min(...ok.map(s => Number(s[k] ?? Infinity)));
  const durationHours = (Date.now() - startedAt.getTime()) / 3600000;
  const summary = {
    complete: finished, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), durationHours: Math.round(durationHours * 100) / 100, targetHours: hours,
    samples: samples.length, samplingErrors: samples.length - ok.length,
    falsePassClosures: falsePass.length, falsePassDetail: falsePass.slice(0, 20), incidentsReopened: flapping, incidentsResolved: resolved, incidentsCreated: created,
    peakWorkerRssMiB: peak('workerRssMiB'), lowestHostAvailableMiB: low('hostAvailableMiB'), lowestDiskFreeGiB: low('diskFreeGiB'),
    spoolBytes: {first: samples.find(s => s.spoolBytes !== undefined)?.spoolBytes ?? null, last: [...samples].reverse().find(s => s.spoolBytes !== undefined)?.spoolBytes ?? null},
    slots, engines, models, modelSpendUsd: spend,
    verdict: finished && durationHours >= Math.min(hours, 6) && falsePass.length === 0 && samples.length - ok.length <= Math.ceil(samples.length * 0.02) ? 'pass' : finished ? 'fail' : 'in-progress',
  };
  fs.mkdirSync(path.dirname(out), {recursive: true});
  fs.writeFileSync(out, JSON.stringify({...summary, sampleRows: samples}, null, 1));
  return summary;
}

const deadline = startedAt.getTime() + hours * 3600000;
let stop = false;
process.on('SIGTERM', () => (stop = true));
process.on('SIGINT', () => (stop = true));
while (!stop && Date.now() < deadline) {
  await sample();
  if (samples.length % 10 === 1) await verdict(false).catch(() => {});
  const wait = Math.min(every, deadline - Date.now());
  for (let t = 0; t < wait && !stop; t += 1000) await new Promise(r => setTimeout(r, 1000));
}
const final = await verdict(!stop);
console.log(JSON.stringify({...final, slots: undefined, engines: undefined, models: undefined}, null, 1));
await db.end();

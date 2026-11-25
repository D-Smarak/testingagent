// M9 Phase 9A live A/B: job dispatch latency (enqueue → leased → started) and dashboard update lag.
//
//   npx tsx scripts/phase-a/m9-dispatch-bench.ts --arm baseline-m8 --jobs 30
//   npx tsx scripts/phase-a/m9-dispatch-bench.ts --arm candidate-m9 --jobs 30
//
// Probe jobs: the Phase 1 `pilot-web` Playwright fixture (real engine, ~1.5 s, loopback only). Between jobs the script
// idles a seeded random 0–3 s so a polling worker's phase is not aligned with job creation (fair to both arms).
// Dispatch latency uses database timestamps only (jobs.created_at → job_events 'leased'/'started'), one clock.
// Dashboard lag: baseline = a real 10 s `/overview` poller (the M8 dashboard loop) observing each job's final status;
// candidate = SSE `/api/v1/events/stream` receipt of `job.updated` for that final status. Both are measured against the
// row's `updated_at` (commit-time upper bound, so lag is never under-reported).
import fs from 'node:fs';
import path from 'node:path';
import {adminApi, server, streamEvents} from '../../packages/cli/src/api.ts';
import {reportRows} from './report-db.ts';
import {summarizeLatencies} from '../../packages/contracts/src/index.ts';
import {state} from '../../apps/coordinator/src/config.ts';

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const arm = arg('arm');
if (!arm || !/^[a-z0-9-]+$/.test(arm)) throw Error('--arm <name> required');
const jobs = Number(arg('jobs', '30'));
const project = arg('project', 'pilot-web')!;
const outDir = path.join(state, 'reports/phase-a/M9');
fs.mkdirSync(outDir, {recursive: true});
const out = path.join(outDir, `9a-dispatch-${arm}.json`);
if (fs.existsSync(out) && !process.argv.includes('--overwrite')) throw Error('Refusing to overwrite ' + out);

let seed = 20261125;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const projectRow = (await adminApi('/projects')).find((p: any) => p.name === project);
if (!projectRow) throw Error('Unknown project ' + project);
const streamAvailable = await adminApi('/events/status').then(() => true, () => false);

// Dashboard-side observers. Both run for the whole benchmark; each records first-seen wall time per (job, status).
const seenByPoll = new Map<string, number>();
const seenBySse = new Map<string, number>();
const stopObservers = new AbortController();
const poller = (async () => {
  // The M8 dashboard: refresh /overview immediately, then every 10 s.
  while (!stopObservers.signal.aborted) {
    try {
      const overview = await adminApi('/overview');
      const now = Date.now();
      for (const j of overview.jobs ?? overview.recentJobs ?? []) {
        const key = `${j.id}:${j.status}`;
        if (!seenByPoll.has(key)) seenByPoll.set(key, now);
      }
    } catch {}
    await sleep(10_000);
  }
})();
const sse = streamAvailable
  ? streamEvents('types=job.updated', f => {
      if (f.event === 'job.updated') {
        const key = `${f.data.id}:${f.data.status}`;
        if (!seenBySse.has(key)) seenBySse.set(key, Date.now());
      }
    }, stopObservers.signal).catch(() => undefined)
  : Promise.resolve();

const created: string[] = [];
const startedAt = new Date().toISOString();
for (let i = 0; i < jobs; i++) {
  await sleep(Math.round(rand() * 3000));
  const job = await adminApi('/jobs', {projectId: projectRow.id, engine: 'playwright', input: {}});
  created.push(job.id);
  for (let t = 0; t < 240; t++) {
    const row = await adminApi('/jobs/' + job.id);
    if (!['queued', 'running'].includes(row.status)) break;
    await sleep(250);
  }
  process.stdout.write(`${i + 1}/${jobs} `);
}
// Let the 10 s poller observe the final job.
await sleep(11_000);
stopObservers.abort();
await Promise.allSettled([poller, sse]);

const rows = reportRows<any>(`SELECT j.id, j.status, j.engine,
    extract(epoch from (l.created_at - j.created_at))*1000 AS leased_ms,
    extract(epoch from (s.created_at - j.created_at))*1000 AS started_ms,
    extract(epoch from j.updated_at)*1000 AS updated_epoch_ms
  FROM jobs j
  LEFT JOIN LATERAL (SELECT created_at FROM job_events WHERE job_id=j.id AND kind='leased' ORDER BY id LIMIT 1) l ON true
  LEFT JOIN LATERAL (SELECT created_at FROM job_events WHERE job_id=j.id AND kind='started' ORDER BY id LIMIT 1) s ON true
  WHERE j.id = ANY(string_to_array(:'ids', ',')::uuid[]) ORDER BY j.created_at`, {ids: created.join(',')});

const leased = rows.map(r => Number(r.leased_ms)).filter(Number.isFinite);
const started = rows.map(r => Number(r.started_ms)).filter(Number.isFinite);
const lag = (seen: Map<string, number>) => rows.map(r => {
  const at = seen.get(`${r.id}:${r.status}`);
  return at === undefined ? NaN : Math.max(0, at - Number(r.updated_epoch_ms));
}).filter(Number.isFinite);
const pollLag = lag(seenByPoll), sseLag = lag(seenBySse);
const report = {
  arm,
  startedAt,
  finishedAt: new Date().toISOString(),
  coordinator: server,
  probe: {project, engine: 'playwright', jobs: rows.length, statuses: rows.reduce((m: any, r) => ((m[r.status] = (m[r.status] ?? 0) + 1), m), {})},
  dispatch: {enqueueToLeasedMs: summarizeLatencies(leased), enqueueToStartedMs: summarizeLatencies(started)},
  dashboardLag: {
    poll10s: {...summarizeLatencies(pollLag), observed: pollLag.length},
    sse: streamAvailable ? {...summarizeLatencies(sseLag), observed: sseLag.length} : {available: false},
  },
  samples: rows.map(r => ({id: r.id, status: r.status, leasedMs: Number(r.leased_ms), startedMs: Number(r.started_ms)})),
};
fs.writeFileSync(out, JSON.stringify(report, null, 2));
console.log('\n' + JSON.stringify({arm, dispatch: report.dispatch, dashboardLag: report.dashboardLag}, null, 2));
console.log('Wrote ' + out);

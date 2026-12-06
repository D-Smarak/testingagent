import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {buildNightlyDigest, renderNightlyDigestMarkdown} from '../../packages/contracts/src/index.ts';
import {digestTick, finishedPromptRunsWithoutDigest, generateRunDigest, localClock, parseDigestSettings, scheduledDigestDay,
  scheduledDigestDue} from '../../apps/coordinator/src/services/nightly-digest.ts';

// D-43 (2026-12-06): the daily digest runs at 10:00 Asia/Kathmandu, and a run digest is made when a prompt run ends. Synthetic data only.
const RUN = '11111111-2222-4333-8444-555555555555';
const JOB_A = '00000000-0000-4000-8000-00000000000a', JOB_B = '00000000-0000-4000-8000-00000000000b';

test('settings: 10:00 Asia/Kathmandu by default; an old hourUtc still means UTC; bad values fall back', () => {
  assert.deepEqual(parseDigestSettings(undefined), {enabled: true, time: '10:00', timeZone: 'Asia/Kathmandu', since: '24h', runDigests: true});
  assert.deepEqual(parseDigestSettings({hourUtc: 5}), {enabled: true, time: '05:00', timeZone: 'UTC', since: '24h', runDigests: true});
  assert.equal(parseDigestSettings({hourUtc: 5, time: '09:30'}).timeZone, 'Asia/Kathmandu', 'time wins over hourUtc');
  assert.deepEqual(parseDigestSettings({time: '25:00', timeZone: 'Mars/Base'}).time, '10:00');
  assert.equal(parseDigestSettings({time: '25:00', timeZone: 'Mars/Base'}).timeZone, 'Asia/Kathmandu');
  assert.equal(parseDigestSettings({time: '08:00', timeZone: 'Europe/Berlin', runDigests: false}).runDigests, false);
});

test('local clock: 04:15 UTC is 10:00 in Kathmandu (UTC+5:45), and the local day can differ from the UTC day', () => {
  assert.deepEqual(localClock(Date.parse('2026-12-06T04:15:00Z'), 'Asia/Kathmandu'), {day: '2026-12-06', minutes: 600});
  assert.deepEqual(localClock(Date.parse('2026-12-06T20:00:00Z'), 'Asia/Kathmandu'), {day: '2026-12-07', minutes: 105});
});

function fakeDb(opts: {setting?: unknown; storedDays?: string[]; runs?: any[]; runDigests?: string[]} = {}) {
  const stored = new Set(opts.storedDays ?? []);
  const runDigests = new Set(opts.runDigests ?? []);
  const inserts: any[][] = [];
  const queries: {sql: string; params: any[]}[] = [];
  const db: any = {query: async (sql: string, params: any[] = []) => {
    queries.push({sql, params});
    if (sql.includes('FROM settings')) return {rows: opts.setting === undefined ? [] : [{value: opts.setting}]};
    if (sql.includes("FROM nightly_digests WHERE trigger='schedule'")) return {rowCount: stored.has(params[0]) ? 1 : 0, rows: []};
    if (sql.includes("input ? 'promptRun'")) return {rows: (opts.runs ?? []).filter(r => !runDigests.has(r.run_id))};
    if (sql.includes('JOIN jobs j ON j.environment_id=e.id')) return {rows: [{id: 'env-1', name: 'qa-clone'}]};
    if (sql.includes('FROM environments')) return {rows: [{id: 'env-1', name: 'staging-live'}]};
    if (sql.includes('count(DISTINCT device_id)')) return {rows: [{total: 2, passed: 1, failed: 1, blocked: 0, devices: 2}]};
    if (sql.includes('FROM incidents i')) return {rows: [{id: '00000000-0000-4000-8000-0000000000c1', title: 'Chat send fails for tester@example.com', severity: 'P1',
      defect_class: 'uncaught-exception', location: '/chat', classification: 'bug', evidence_level: 2, rank_score: null, cluster_id: null, cluster_title: null,
      first_seen_at: new Date('2026-12-06T05:00:00Z'), last_seen_at: new Date('2026-12-06T05:10:00Z'), occurrence_count: 1, last_job_id: JOB_B, job_id: JOB_B,
      server_side: null, sightings: 1, runs: 1}]};
    if (sql.startsWith('INSERT INTO nightly_digests')) {
      inserts.push(params);
      if (sql.includes('prompt_run_id')) {
        if (runDigests.has(params[7])) return {rowCount: 0, rows: []};
        runDigests.add(params[7]);
      } else if (params[2] === 'schedule') {
        if (stored.has(params[1])) return {rowCount: 0, rows: []};
        stored.add(params[1]);
      }
      return {rowCount: 1, rows: []};
    }
    return {rows: [], rowCount: 0};
  }};
  return {db, inserts, queries};
}

test('schedule: due at 10:00 Kathmandu by default, stored once per local day', async () => {
  const {db, inserts} = fakeDb();
  assert.equal(await scheduledDigestDue(db, Date.parse('2026-12-06T04:14:00Z')), false, '09:59 local');
  assert.equal(await scheduledDigestDay(db, Date.parse('2026-12-06T04:15:00Z')), '2026-12-06', '10:00 local');
  const logs: string[] = [];
  await digestTick(db, m => logs.push(m), Date.parse('2026-12-06T04:16:00Z'));
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0][1], '2026-12-06');
  assert.equal(inserts[0][2], 'schedule');
  assert.match(logs[0], /daily digest .*10:00 Asia\/Kathmandu/);
  await digestTick(db, () => undefined, Date.parse('2026-12-06T09:00:00Z'));
  assert.equal(inserts.length, 1, 'not twice on the same local day');
});

test('schedule: an old hourUtc setting keeps its meaning', async () => {
  const {db} = fakeDb({setting: {hourUtc: 2}});
  assert.equal(await scheduledDigestDue(db, Date.parse('2026-12-06T01:59:00Z')), false);
  assert.equal(await scheduledDigestDue(db, Date.parse('2026-12-06T02:00:00Z')), true);
});

test('run digest: made once when every linked job of a prompt run has finished, scoped to those jobs', async () => {
  const run = {run_id: RUN, job_ids: [JOB_A, JOB_B], started_at: new Date('2026-12-06T04:50:00Z'), text: 'Two users chat; mail me at tester@example.com'};
  const {db, inserts, queries} = fakeDb({setting: {time: '23:59'}, runs: [run]});
  const found = await finishedPromptRunsWithoutDigest(db);
  assert.deepEqual(found.map(r => r.runId), [RUN]);
  const finishedQuery = queries.find(q => q.sql.includes("input ? 'promptRun'"))!;
  assert.match(finishedQuery.sql, /bool_and\(status = ANY/);
  assert.deepEqual(finishedQuery.params[0], ['passed', 'failed', 'blocked', 'cancelled', 'interrupted']);
  assert.match(finishedQuery.sql, /idempotency_key LIKE 'prompt-run:%'/, 'iOS prompt jobs are linked only by their idempotency key');
  const logs: string[] = [];
  await digestTick(db, m => logs.push(m), Date.parse('2026-12-06T05:20:00Z'));
  assert.equal(inserts.length, 1, 'only the run digest (the daily one is not due yet)');
  const [, , trigger, sinceAt, , markdown, summary, promptRunId] = inserts[0];
  assert.equal(trigger, 'run');
  assert.equal(promptRunId, RUN);
  assert.equal(sinceAt, '2026-12-06T04:50:00.000Z', 'window starts at the run start');
  assert.equal(summary.kind, 'run');
  assert.equal(summary.promptRun.firstJobId, JOB_A);
  assert.ok(!JSON.stringify(summary).includes('tester@example.com'), 'prompt text is redacted');
  assert.match(markdown, /# TestingAgent run digest/);
  assert.match(markdown, /2 linked job\(s\)/);
  assert.ok(!markdown.includes('tester@example.com'));
  const incidentQuery = queries.find(q => q.sql.includes('FROM incidents i'))!;
  assert.deepEqual(incidentQuery.params[3], [JOB_A, JOB_B], 'findings are limited to the run jobs');
  assert.match(logs[0], /run digest .* for prompt run 11111111/);
  await digestTick(db, () => undefined, Date.parse('2026-12-06T05:25:00Z'));
  assert.equal(inserts.length, 1, 'one run digest per prompt run');
  const again = await generateRunDigest(db, {runId: RUN, jobIds: [JOB_A, JOB_B], startedAt: '2026-12-06T04:50:00.000Z', text: null});
  assert.equal(again.id, null, 'the unique prompt_run_id keeps a second one out');
});

test('run digest: off with settings.digest.runDigests=false', async () => {
  const run = {run_id: RUN, job_ids: [JOB_A], started_at: new Date('2026-12-06T04:50:00Z'), text: null};
  const {db, inserts} = fakeDb({setting: {time: '23:59', runDigests: false}, runs: [run]});
  await digestTick(db, () => undefined, Date.parse('2026-12-06T05:20:00Z'));
  assert.equal(inserts.length, 0);
});

test('render: the daily digest keeps its wording; a run digest names its run', () => {
  const base = {generatedAt: '2026-12-06T05:00:00.000Z', sinceIso: '2026-12-06T04:00:00.000Z', untilIso: '2026-12-06T05:00:00.000Z', environments: ['qa-clone'],
    runs: {total: 0, passed: 0, failed: 0, blocked: 0, devices: 0}, incidents: []};
  const link = (k: string, id: string) => `https://ta.example/#${k}/${id}`;
  const daily = renderNightlyDigestMarkdown(buildNightlyDigest(base), link);
  assert.match(daily, /# TestingAgent nightly digest/);
  assert.match(daily, /No new findings last night\./);
  const run = renderNightlyDigestMarkdown(buildNightlyDigest({...base, promptRun: {id: RUN, text: 'Check chat', jobs: 2, firstJobId: JOB_A}}), link);
  assert.match(run, /No new findings in this run\./);
  assert.ok(run.includes(`#run/${JOB_A}`), 'links to the first job of the run');
});

test('migration 0022: run trigger and a unique prompt_run_id, additive only', () => {
  const sql = fs.readFileSync(new URL('../../apps/coordinator/src/db/migrations/0022_run_digests.sql', import.meta.url), 'utf8');
  assert.match(sql, /'run'/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS nightly_digests_prompt_run/);
  assert.doesNotMatch(sql, /DROP TABLE|DROP COLUMN/i);
});

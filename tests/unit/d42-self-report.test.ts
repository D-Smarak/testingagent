import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OWN_ISSUE_KINDS, ownIssueFor, ownIssueKind, ownIssueUpdateSchema, summaryTemplate, ERROR_CLASSES,
} from '../../packages/contracts/src/index.ts';
import {ownIssueFingerprint, recordOwnIssue, selfReportJob, updateOwnIssue} from '../../apps/coordinator/src/services/own-issues.ts';
import {completeJob} from '../../apps/coordinator/src/services/results.ts';
import {errorSite} from '../../packages/worker/src/shared/error-class.ts';
import {formatOwnBugs} from '../../packages/cli/src/commands/own-bugs.ts';

const JOB = {id: '00000000-0000-4000-8000-000000000001', project_id: '00000000-0000-4000-8000-0000000000aa', engine: 'mobile-explore'};

// ---------- Classification: app defect vs our error ----------

test('app verdicts are never TestingAgent issues', () => {
  const appOutcomes: [string, any][] = [
    ['passed', {status: 'passed', summary: 'ok', details: {}}],
    // Found app defects: failed assertions.
    ['failed', {status: 'failed', summary: 'Mobile exploration (rule) found 3 confirmed defect(s)', details: {}, assertions: [{status: 'failed'}]}],
    // A failed acceptance test with no assertions (Phase 1 incident).
    ['failed', {status: 'failed', summary: 'Browser acceptance failed', details: {}}],
    // An unclassified exception stays a product failure (shared/error-class.ts): `Maestro acceptance failed` is thrown too.
    ['failed', {status: 'failed', summary: 'Error: Android Maestro acceptance failed', details: {exception: true}}],
    ['failed', {status: 'failed', summary: 'TypeError: fetch failed', details: {exception: true}}],
    // A person cancelled it.
    ['blocked', {status: 'blocked', summary: 'Error: Job aborted', details: {exception: true, cancelled: true}}],
    ['cancelled', {status: 'cancelled', summary: 'cancelled', details: {}}],
    ['queued', {status: 'queued'}],
  ];
  for (const [status, result] of appOutcomes) {
    assert.equal(ownIssueKind(status, result), undefined, `${status}: ${result.summary}`);
    assert.equal(ownIssueFor(JOB, status, result), undefined);
  }
});

test('jobs that ended because of TestingAgent are classified by kind', () => {
  const rows: [string, any, string][] = [
    ['blocked', {summary: 'TypeError: x is undefined', details: {exception: true, errorClass: 'engine-exception'}}, 'engine-exception'],
    ['blocked', {summary: 'spawn adb ENOENT', details: {exception: true, errorClass: 'tool-crash'}}, 'tool-crash'],
    ['blocked', {summary: 'Worker API 503', details: {exception: true, errorClass: 'coordinator-error'}}, 'coordinator-error'],
    ['blocked', {summary: 'disk low', details: {exception: true, errorClass: 'host-disk-low'}}, 'host-disk-low'],
    ['blocked', {summary: 'Live schema unavailable (HTTP 502)', details: {exception: true, errorClass: 'upstream-unavailable'}}, 'target-unavailable'],
    ['blocked', {summary: 'Target unavailable; job not run: health /api/health unreachable: ECONNREFUSED', details: {targetDown: true}}, 'target-unavailable'],
    ['blocked', {summary: 'Lease expired', details: {exception: true, localLeaseExpired: true}}, 'lease-expired'],
    ['blocked', {summary: 'Error: device gone', details: {exception: true, interrupted: true, recoverableDevice: true}}, 'device-unavailable'],
    ['blocked', {summary: 'No device', details: {exception: true, deviceUnavailable: true}}, 'device-unavailable'],
    ['blocked', {summary: 'Refused', details: {exception: true, policyBlocked: true}}, 'policy-blocked'],
    ['blocked', {summary: 'Model gateway 429', details: {engineError: true}}, 'model-error'],
    ['blocked', {summary: 'Verification finished but evidence uploads are pending', details: {evidencePending: true}, assertions: [{status: 'failed'}]}, 'evidence-upload'],
    ['blocked', {summary: 'Flutter build timed out after 900 s', details: {}}, 'step-timeout'],
    ['blocked', {summary: 'Error: Job aborted', details: {exception: true}}, 'unclassified-exception'],
    ['blocked', {summary: 'Web runner did not finish', details: {exitCode: 1}}, 'could-not-run'],
    ['blocked', {summary: 'Mobile exploration (rule) blocked: sign-in failed and no API traffic', details: {}}, 'could-not-run'],
    ['interrupted', null, 'worker-lost'],
  ];
  for (const [status, result, kind] of rows) {
    assert.equal(ownIssueKind(status, result && {status, ...result}), kind, `${status}: ${result?.summary}`);
    const report = ownIssueFor(JOB, status, result && {status, ...result})!;
    assert.equal(report.kind, kind);
    assert.ok(kind in OWN_ISSUE_KINDS);
  }
  // Every worker infrastructure class maps to an own-issue kind.
  for (const errorClass of ERROR_CLASSES) assert.ok(ownIssueKind('blocked', {details: {errorClass}}), errorClass);
});

// ---------- Fingerprint stability ----------

test('fingerprints ignore ids, numbers, quoted text, URLs, e-mails and paths, but not kind, engine or site', () => {
  const a = ownIssueFor(JOB, 'blocked', {summary: 'Account "alice@example.com" is not configured for 7f3c2a1e-0000-4000-8000-123456789abc after 3 tries at https://stg.example.test/api/x', details: {}})!;
  const b = ownIssueFor({engine: JOB.engine}, 'blocked', {summary: 'Account "bob@example.org" is not configured for 11111111-2222-4333-8444-555555555555 after 12 tries at https://qa.example.test/api/y', details: {}})!;
  assert.equal(a.key, b.key);
  assert.equal(ownIssueFingerprint(a), ownIssueFingerprint(b));
  assert.match(ownIssueFingerprint(a), /^[a-f0-9]{64}$/);
  for (const secretish of ['alice', 'example.com', '7f3c2a1e', 'stg.example', '3 tries']) {
    assert.ok(!a.title.includes(secretish), `title leaks ${secretish}: ${a.title}`);
    assert.ok(!a.key.includes(secretish), `key leaks ${secretish}`);
  }
  // The error text keeps the detail for the lead (redacted again on storage), but never enters the fingerprint.
  assert.match(a.error, /alice/);
  // Different engine, kind or site: different issue.
  assert.notEqual(ownIssueFor({...JOB, engine: 'web'}, 'blocked', {summary: 'Account "x" is not configured for y', details: {}})!.key, a.key);
  assert.notEqual(ownIssueFor(JOB, 'blocked', {summary: 'Account "x" is not configured', details: {targetDown: true}})!.key,
    ownIssueFor(JOB, 'blocked', {summary: 'Account "x" is not configured', details: {}})!.key);
  // The worker's code location wins over the summary, so a changed message from the same throw keeps its identity.
  const s1 = ownIssueFor(JOB, 'blocked', {summary: 'TypeError: a', details: {exception: true, errorClass: 'engine-exception', errorSite: 'packages/worker/src/engines/flutter/explore-core.ts:runExploreLoop'}})!;
  const s2 = ownIssueFor(JOB, 'blocked', {summary: 'TypeError: b is not a function', details: {exception: true, errorClass: 'engine-exception', errorSite: 'packages/worker/src/engines/flutter/explore-core.ts:runExploreLoop'}})!;
  assert.equal(s1.key, s2.key);
  assert.equal(s1.site, 'packages/worker/src/engines/flutter/explore-core.ts:runExploreLoop');
  // A malformed site (e.g. user text smuggled in) is ignored in favour of the template.
  const bad = ownIssueFor(JOB, 'blocked', {summary: 'TypeError: a', details: {errorClass: 'engine-exception', errorSite: 'hello world <script>'}})!;
  assert.equal(bad.site, summaryTemplate('TypeError: a'));
  assert.equal(summaryTemplate("health /api/v1/health answered HTTP 503 after 1.5 s (job 'abc')"), 'health <path> answered HTTP <n> after <n> s (job <q>)');
});

test('errorSite: first TestingAgent frame, relative, without line numbers, stable across sites', () => {
  const stack = (root: string, line: number) => Object.assign(new TypeError('x'), {stack: [
    "TypeError: Cannot read properties of undefined (reading 'map')",
    `    at Array.map (<anonymous>)`,
    `    at Object.parse (${root}/node_modules/zod/lib/index.js:10:5)`,
    `    at async runExploreLoop (${root}/packages/worker/src/engines/flutter/explore-core.ts:${line}:17)`,
    `    at async execute (${root}/packages/worker/src/index.ts:102:18)`,
  ].join('\n')});
  const a = errorSite(stack('/home/ta-agent/testingagent', 600));
  const b = errorSite(stack('/Users/mac/testingagent', 655));
  assert.equal(a, 'packages/worker/src/engines/flutter/explore-core.ts:runExploreLoop');
  assert.equal(a, b);
  const anonymous = Object.assign(Error('x'), {stack: 'Error: x\n    at file:///srv/ta/packages/worker/src/engines/web/index.ts:79:3'});
  assert.equal(errorSite(anonymous), 'packages/worker/src/engines/web/index.ts');
  assert.equal(errorSite(Object.assign(Error('x'), {stack: 'Error: x\n    at node:internal/process:1:1'})), undefined);
  assert.equal(errorSite('not an error'), undefined);
});

// ---------- Merging ----------

/** In-memory `testingagent_issues` with the upsert semantics of services/own-issues.ts (fingerprint is unique). */
function fakeStore() {
  const rows = new Map<string, any>();
  const occurrences: any[] = [];
  const sql: string[] = [];
  const db = {
    rows, occurrences, sql,
    query: async (text: string, params: any[] = []) => {
      sql.push(text);
      if (text.startsWith('WITH prev AS')) {
        const [id, fingerprint, kind, engine, site, title, error, jobId, projectId] = params;
        const prev = rows.get(fingerprint);
        if (!prev) {
          const row = {id, fingerprint, kind, engine, site, title, last_error: error, state: 'new', occurrence_count: 1, reopen_count: 0, first_job_id: jobId, last_job_id: jobId, last_project_id: projectId};
          rows.set(fingerprint, row);
          return {rowCount: 1, rows: [{id, occurrence_count: 1, state: 'new', previous_state: null}]};
        }
        const previous = prev.state;
        Object.assign(prev, {occurrence_count: prev.occurrence_count + 1, last_error: error, last_job_id: jobId ?? prev.last_job_id,
          reopen_count: prev.reopen_count + (previous === 'fixed' ? 1 : 0), state: previous === 'fixed' ? 'new' : previous});
        return {rowCount: 1, rows: [{id: prev.id, occurrence_count: prev.occurrence_count, state: prev.state, previous_state: previous}]};
      }
      if (text.startsWith('INSERT INTO testingagent_issue_occurrences')) {
        occurrences.push({issue_id: params[0], job_id: params[1], error: params[2]});
        return {rowCount: 1, rows: []};
      }
      if (text.startsWith('UPDATE testingagent_issues')) {
        const row = [...rows.values()].find(r => r.id === params[0]);
        if (!row) return {rowCount: 0, rows: []};
        Object.assign(row, {state: params[1], ...(params[2] ? {labels: JSON.parse(params[2])} : {}), fixed_commit: params[1] === 'fixed' ? params[4] : null});
        return {rowCount: 1, rows: [row]};
      }
      return {rowCount: 1, rows: []};
    },
  };
  return db;
}

test('repeats merge into one issue and count; a repeat after a fix reopens it as a regression', async () => {
  const db = fakeStore();
  const result = (n: number) => ({status: 'blocked', summary: `Target unavailable; job not run: health /api/health answered HTTP 50${n}`, details: {targetDown: true}});
  const r1 = await recordOwnIssue(db, ownIssueFor(JOB, 'blocked', result(2))!, {jobId: 'j1', projectId: 'p'});
  const r2 = await recordOwnIssue(db, ownIssueFor(JOB, 'blocked', result(3))!, {jobId: 'j2', projectId: 'p'});
  assert.equal(db.rows.size, 1);
  assert.equal(r1!.id, r2!.id);
  assert.equal(r1!.created, true);
  assert.equal(r2!.created, false);
  assert.equal(r2!.occurrenceCount, 2);
  assert.deepEqual(db.occurrences.map(o => o.job_id), ['j1', 'j2']);

  // A different failure is a different issue.
  await recordOwnIssue(db, ownIssueFor(JOB, 'blocked', {status: 'blocked', summary: 'Web runner did not finish', details: {}})!, {jobId: 'j3'});
  assert.equal(db.rows.size, 2);

  // Lead: labelled → fixing → fixed (commit required), then the same failure happens again.
  assert.equal(ownIssueUpdateSchema.safeParse({state: 'fixed'}).success, false, 'fixed requires the commit');
  assert.equal(ownIssueUpdateSchema.safeParse({state: 'fixed', commit: 'not-a-sha'}).success, false);
  assert.equal(ownIssueUpdateSchema.safeParse({state: 'wontfix'}).success, false);
  await updateOwnIssue(db, r1!.id, ownIssueUpdateSchema.parse({state: 'labelled', labels: ['infra', 'target']}));
  await updateOwnIssue(db, r1!.id, ownIssueUpdateSchema.parse({state: 'fixing'}));
  const fixed = await updateOwnIssue(db, r1!.id, ownIssueUpdateSchema.parse({state: 'fixed', commit: 'abc1234'}));
  assert.equal(fixed.fixed_commit, 'abc1234');
  assert.deepEqual(fixed.labels, ['infra', 'target']);
  const again = await recordOwnIssue(db, ownIssueFor(JOB, 'blocked', result(2))!, {jobId: 'j4'});
  assert.equal(again!.reopened, true);
  assert.equal(again!.state, 'new');
  assert.equal(again!.occurrenceCount, 3);
  assert.equal([...db.rows.values()].find(r => r.id === r1!.id).reopen_count, 1);
});

test('stored errors are redacted and never carry credentials', async () => {
  const db = fakeStore();
  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ';
  await recordOwnIssue(db, ownIssueFor(JOB, 'blocked', {summary: `Sign-in failed with Bearer abc.def.ghi and ${token}`, details: {}})!, {jobId: 'j1'});
  const [row] = db.rows.values();
  assert.ok(!row.last_error.includes(token));
  assert.ok(!row.last_error.includes('abc.def.ghi'));
  assert.ok(!db.occurrences[0].error.includes(token));
});

test('completeJob files our errors as testingagent issues and leaves app findings alone', async () => {
  const run = async (clean: any, engine = 'web') => {
    const db = fakeStore();
    const original = db.query;
    db.query = async (text: string, params: any[] = []) => {
      if (text.startsWith('UPDATE jobs SET status=$2')) return {rowCount: 1, rows: [{id: params[0]}]};
      return original(text, params);
    };
    await completeJob(db as any, {...JOB, engine, input: {}, environment_id: null, device_id: null, attempts: 1, max_attempts: 2}, clean, 'fence');
    return db;
  };
  const app = await run({status: 'failed', summary: 'Found 2 defects', evidence: [], details: {}, assertions: []});
  assert.equal(app.rows.size, 0, 'a failed (app) job is not ours');
  assert.ok(app.sql.some(s => s.startsWith('INSERT INTO incidents')), 'it stays an app incident');

  const ours = await run({status: 'blocked', summary: 'TypeError: boom', evidence: [], details: {exception: true, errorClass: 'engine-exception', errorSite: 'packages/worker/src/engines/web/index.ts:run'}});
  assert.equal(ours.rows.size, 1);
  const [row] = ours.rows.values();
  assert.equal(row.kind, 'engine-exception');
  assert.equal(row.site, 'packages/worker/src/engines/web/index.ts:run');
  assert.equal(row.first_job_id, JOB.id);
  assert.ok(ours.sql.some(s => s.includes("'testingagent_issue_recorded'")));
  assert.ok(!ours.sql.some(s => s.startsWith('INSERT INTO incidents')), 'and never an app incident');

  // A device interruption that is retried has not ended yet: nothing is filed until the last attempt.
  const retried = await run({status: 'blocked', summary: 'device gone', evidence: [], details: {exception: true, recoverableDevice: true, interrupted: true}});
  assert.equal(retried.rows.size, 0);
});

test('a failing self-report never fails the job result (savepoint)', async () => {
  const sql: string[] = [];
  const db = {query: async (text: string) => {
    sql.push(text);
    if (text.startsWith('WITH prev AS')) throw Error('relation "testingagent_issues" does not exist');
    return {rowCount: 1, rows: []};
  }};
  const recorded = await selfReportJob(db, JOB, 'blocked', {status: 'blocked', summary: 'x', details: {targetDown: true}});
  assert.equal(recorded, undefined);
  assert.deepEqual(sql.filter(s => /SAVEPOINT/.test(s)), ['SAVEPOINT own_issue', 'ROLLBACK TO SAVEPOINT own_issue']);
});

test('own-bugs CLI lists state, count and recency', () => {
  const now = new Date(Date.now() - 5 * 60_000).toISOString();
  const out = formatOwnBugs({counts: {new: 1, labelled: 0, fixing: 1, fixed: 0}, issues: [
    {id: 'i1', state: 'new', occurrence_count: 4, last_seen_at: now, title: 'web: could-not-run at Web runner did not finish', labels: []},
    {id: 'i2', state: 'fixing', occurrence_count: 1, last_seen_at: now, title: 'mobile-explore: tool-crash at x', labels: ['driver']},
  ]});
  assert.match(out, /^TestingAgent issues: new 1, labelled 0, fixing 1, fixed 0/);
  assert.match(out, /new\s+x4\s+5m ago\s+i1\s+web: could-not-run/);
  assert.match(out, /\[driver\]/);
});

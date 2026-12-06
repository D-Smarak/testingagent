import test from 'node:test';
import assert from 'node:assert/strict';
import {buildNightlyDigest, compareFindings, isNoiseFinding, recipeLine, renderNightlyDigestMarkdown, type DigestIncident} from '../../packages/contracts/src/index.ts';
import {buildNightlyDigestFor, generateNightlyDigest, parseSince, scheduledDigestDue} from '../../apps/coordinator/src/services/nightly-digest.ts';

// W11 Y2.1. All findings below are synthetic.
const SINCE = '2026-12-05T18:00:00.000Z';
const UNTIL = '2026-12-06T06:00:00.000Z';
let n = 0;
const inc = (o: Partial<DigestIncident>): DigestIncident => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, title: 'Finding', severity: 'P2', defectClass: 'uncaught-exception', location: '/home',
  classification: 'bug', evidenceLevel: null, rankScore: null, clusterId: null, clusterTitle: null, firstSeenAt: '2026-12-05T20:00:00.000Z',
  lastSeenAt: '2026-12-05T21:00:00.000Z', windowSightings: 1, windowRuns: 1, totalSightings: 1, steps: [], serverSide: null, lastJobId: null,
  evidenceArtifactIds: [], ...o,
});
const link = (kind: string, id: string) => `https://ta.example/#${kind}/${id}`;

test('ranking: evidence level, then severity, then server-side backend, then how often it was seen', () => {
  const e3p2 = inc({title: 'E3 P2', evidenceLevel: 3});
  const e1p0 = inc({title: 'E1 P0', evidenceLevel: 1, severity: 'P0'});
  const p1backend = inc({title: 'P1 backend', severity: 'P1', serverSide: {side: 'backend', excerpt: '[api] "POST /api/x" 500', reason: 'Server answered HTTP 500'}});
  const p1front = inc({title: 'P1 frontend', severity: 'P1', windowRuns: 5, windowSightings: 9, serverSide: {side: 'frontend', excerpt: null, reason: null}});
  const p1often = inc({title: 'P1 unlabelled often', severity: 'P1', windowRuns: 6});
  const p1once = inc({title: 'P1 unlabelled once', severity: 'P1'});
  const order = [p1once, p1front, e1p0, p1often, p1backend, e3p2].sort(compareFindings).map(i => i.title);
  assert.deepEqual(order, ['E3 P2', 'E1 P0', 'P1 backend', 'P1 frontend', 'P1 unlabelled often', 'P1 unlabelled once']);
});

test('groups: by cluster, new vs repeat by first sighting, self issues and accessibility noise kept out of the bug lists', () => {
  const d = buildNightlyDigest({generatedAt: UNTIL, sinceIso: SINCE, untilIso: UNTIL, environments: ['staging-live'],
    runs: {total: 12, passed: 3, failed: 8, blocked: 1, devices: 3},
    incidents: [
      inc({title: 'Wallet crash A', severity: 'P1', clusterId: 'c1', clusterTitle: 'Wallet top-up crashes', location: '/wallet', windowSightings: 2, windowRuns: 2,
        steps: ['Open Wallet', 'Tap "Top up"', 'Type "100" into "Amount"']}),
      inc({title: 'Wallet crash B', severity: 'P2', clusterId: 'c1', location: '/wallet/topup', windowSightings: 1, firstSeenAt: '2026-12-01T10:00:00.000Z',
        serverSide: {side: 'backend', excerpt: '[nepolive_api] "POST /api/wallet/topup HTTP/1.1" 500', reason: 'Server answered HTTP 500'}}),
      inc({title: 'Chat send fails', severity: 'P1', firstSeenAt: '2026-11-30T10:00:00.000Z', location: '/chat'}),
      inc({title: 'Small tap target on Follow button', severity: 'P1', defectClass: 'accessibility', windowSightings: 40, windowRuns: 9}),
      inc({title: 'Touch target 30x30dp', severity: 'P2', defectClass: 'small-touch-target'}),
      inc({title: 'Driver lost the device mid-run', severity: 'P0', defectClass: 'harness-device-lost', classification: 'testingagent-issue'}),
    ]});
  assert.equal(d.counts.groups, 2, 'two bug groups: the wallet cluster and chat');
  assert.deepEqual(d.repeatFindings.map(g => g.title), ['Wallet top-up crashes', 'Chat send fails'],
    'a cluster with an older member is a repeat; the wallet group ranks first (P1 + backend)');
  assert.equal(d.newFindings.length, 0);
  const wallet = d.repeatFindings[0];
  assert.equal(wallet.members, 2);
  assert.equal(wallet.windowSightings, 3);
  assert.equal(wallet.serverSide?.side, 'backend', 'the group carries the server-side label of a member');
  assert.equal(wallet.recipe, 'Open Wallet → Tap "Top up" → Type "100" into "Amount"');
  assert.deepEqual(d.selfIssues.map(g => g.title), ['Driver lost the device mid-run']);
  assert.deepEqual(d.noise.map(g => g.title).sort(), ['Small tap target on Follow button', 'Touch target 30x30dp']);
  assert.equal(d.counts.backend, 1);

  const md = renderNightlyDigestMarkdown(d, link);
  const pos = (s: string) => md.indexOf(s);
  assert.ok(pos('## New findings') < pos('## Repeat findings'));
  assert.ok(pos('## Repeat findings') < pos("## TestingAgent's own issues"));
  assert.ok(pos("## TestingAgent's own issues") < pos('## Appendix: accessibility and touch-target findings'));
  assert.ok(pos('Small tap target') > pos('## Appendix'), 'noise only in the appendix, never the top, even when seen most often');
  assert.ok(pos('Wallet top-up crashes') < pos('Chat send fails'));
  assert.ok(pos('Driver lost the device') > pos("## TestingAgent's own issues") && pos('Driver lost the device') < pos('## Appendix'));
  assert.match(md, /Server side: server \(backend\) — Server answered HTTP 500\n {5}`\[nepolive_api\] "POST \/api\/wallet\/topup HTTP\/1\.1" 500`/);
  assert.match(md, /Reproduce: Open Wallet → Tap "Top up"/);
  assert.match(md, /\[bug\]\(https:\/\/ta\.example\/#bug\/0{8}-/);
  assert.match(md, /No new findings last night\./);
});

test('recipe line: arrows, bounded, and a fallback when no steps were recorded', () => {
  assert.equal(recipeLine({steps: [], location: '/feed'}), 'Open /feed and look for the problem (no recorded steps)');
  assert.ok(recipeLine({steps: Array(40).fill('Tap "Something long enough"'), location: '/x'}).length <= 220);
  assert.equal(isNoiseFinding({defectClass: 'uncaught-exception', title: 'Null check operator on /wallet'}), false);
  assert.equal(isNoiseFinding({defectClass: 'f05', title: 'Icon button has no semantics label'}), true);
});

test('since: relative and ISO windows, capped at 7 days, invalid rejected', () => {
  const now = Date.parse(UNTIL);
  assert.equal(parseSince('24h', now), now - 24 * 3600_000);
  assert.equal(parseSince('90m', now), now - 90 * 60_000);
  assert.equal(parseSince(SINCE, now), Date.parse(SINCE));
  assert.equal(parseSince('30d', now), now - 7 * 86_400_000);
  assert.throws(() => parseSince('soon', now), /since must be/);
  assert.throws(() => parseSince('2026-12-07T00:00:00.000Z', now), /since must be/);
});

test('service: reads the staging rows, redacts text, stores one scheduled digest per day', async () => {
  const queries: {sql: string; params: any[]}[] = [];
  let stored = 0;
  const bug = '00000000-0000-4000-8000-00000000aaaa', job = '00000000-0000-4000-8000-00000000bbbb';
  const db: any = {query: async (sql: string, params: any[] = []) => {
    queries.push({sql, params});
    if (sql.includes('FROM environments')) return {rows: [{id: 'env-1', name: 'staging-live'}]};
    if (sql.includes('count(DISTINCT device_id)')) return {rows: [{total: 4, passed: 1, failed: 3, blocked: 0, devices: 2}]};
    if (sql.includes('FROM incidents i')) return {rows: [{id: bug, title: 'Profile of tester@example.com shows +977 9812345678', severity: 'P1', defect_class: 'uncaught-exception',
      location: '/profile', classification: 'bug', evidence_level: null, rank_score: null, cluster_id: null, cluster_title: null,
      first_seen_at: new Date('2026-12-05T22:00:00Z'), last_seen_at: new Date('2026-12-05T23:00:00Z'), occurrence_count: 3, last_job_id: job, job_id: job,
      server_side: {side: 'backend', excerpt: '[api] ERROR Bearer abc.def.ghi', reason: 'Server answered HTTP 500'}, sightings: 2, runs: 2}]};
    if (sql.includes('FROM decision_cards')) return {rows: [{id: bug, minimal_steps: ['Open Profile', 'Tap "Edit"']}]};
    if (sql.includes('FROM artifacts')) return {rows: [{id: 'art-1', job_id: job}]};
    if (sql.includes('FROM model_usage')) return {rows: [{model: 'codex:gpt-6-luna', calls: 3, inputTokens: 100, outputTokens: 20}]};
    if (sql.startsWith('INSERT INTO nightly_digests')) return {rowCount: stored++ === 0 ? 1 : 0, rows: []};
    if (sql.includes("FROM settings")) return {rows: [{value: {hourUtc: 5}}]};
    if (sql.includes("FROM nightly_digests WHERE trigger='schedule'")) return {rowCount: stored ? 1 : 0, rows: []};
    return {rows: [], rowCount: 0};
  }};
  const d = await buildNightlyDigestFor(db, {since: '12h', now: Date.parse(UNTIL)});
  assert.deepEqual(d.environments, ['staging-live']);
  const g = d.newFindings[0];
  assert.ok(g, 'first seen inside the window: new');
  assert.ok(!g.title.includes('tester@example.com') && !g.title.includes('9812345678'), g.title);
  assert.ok(!g.serverSide!.excerpt!.includes('abc.def.ghi'));
  assert.deepEqual(g.representative.evidenceArtifactIds, ['art-1']);
  assert.equal(d.modelUse[0].calls, 3);
  assert.equal(await scheduledDigestDue(db, Date.parse('2026-12-06T04:59:00Z')), false, 'before the hour');
  assert.equal(await scheduledDigestDue(db, Date.parse('2026-12-06T05:01:00Z')), true);
  const first = await generateNightlyDigest(db, 'schedule', {now: Date.parse(UNTIL)});
  assert.ok(first.id);
  assert.match(first.markdown, /Reproduce: Open Profile → Tap "Edit"/);
  assert.equal(await scheduledDigestDue(db, Date.parse('2026-12-06T05:01:00Z')), false, 'one scheduled digest per day');
  const second = await generateNightlyDigest(db, 'schedule', {now: Date.parse(UNTIL)});
  assert.equal(second.id, null, 'a second scheduled digest for the same day is not stored');
  const insert = queries.find(q => q.sql.startsWith('INSERT INTO nightly_digests'))!;
  assert.equal(insert.params[1], '2026-12-06');
  assert.ok(!String(insert.params[5]).includes('tester@example.com'));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import {measure, decide, evaluate, median, parseBaseline, probeUrl, isDayWindow} from '../../scripts/w11/night-guard.ts';

const baseline = parseBaseline(JSON.parse(fs.readFileSync('infra/fleet/contabo/staging-baseline.json', 'utf8')));
const samples = (ms: number, code = 200, n = 5) => Object.fromEntries(baseline.urls.map(u => [u.url, Array.from({length: n}, () => ({ms, code}))]));

test('baseline file: six URLs at 50 ms, factor 3, stop at 2000 ms (D-39)', () => {
  assert.equal(baseline.urls.length, 6);
  assert.equal(baseline.factor, 3);
  assert.equal(baseline.stopMs, 2000);
  assert.equal(parseBaseline({factor: 3, urls: [{url: 'https://x/', baselineMs: 50}]}).stopMs, 2000, 'default stopMs');
  assert.ok(baseline.urls.every(u => u.baselineMs === 50));
});

test('median and the 3x rule', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(evaluate(baseline, samples(150)).flagged, false, 'exactly 3x is not above');
  const slow = evaluate(baseline, samples(151));
  assert.equal(slow.slow.length, 6);
  const one = samples(50);
  one[baseline.urls[2]!.url] = [200, 200, 200, 40, 40].map(ms => ({ms, code: 200}));
  assert.deepEqual(evaluate(baseline, one).slow, [baseline.urls[2]!.url]);
});

test('non-2xx counts only when more than half of the requests fail; no samples is flagged', () => {
  const s = samples(50);
  s[baseline.urls[0]!.url] = [200, 500, 500, 200, 200].map((code) => ({ms: 50, code}));
  assert.equal(evaluate(baseline, s).bad.length, 0);
  s[baseline.urls[0]!.url] = [200, 500, 500, 502, 200].map((code) => ({ms: 50, code}));
  assert.deepEqual(evaluate(baseline, s).bad, [baseline.urls[0]!.url]);
  assert.equal(evaluate(baseline, {}).flagged, true);
});

test('decision (D-39): above 3x is recorded, not a stop; above stopMs in both stops; a recovered second does not stop; bad in both stops', () => {
  const ok = evaluate(baseline, samples(40)), slow = evaluate(baseline, samples(400)), over = evaluate(baseline, samples(2500));
  assert.deepEqual([slow.flagged, slow.alarm, slow.slow.length, slow.over.length], [true, false, 6, 0], '400 ms: above 3x, no alarm');
  assert.deepEqual([over.alarm, over.over.length], [true, 6]);
  assert.equal(evaluate(baseline, samples(2000)).alarm, false, 'exactly stopMs is not above');
  assert.equal(decide(ok).stop, false);
  assert.equal(decide(slow, slow).stop, false, '3x-slow in both measurements is capacity data, not a stop');
  assert.equal(decide(over, ok).stop, false);
  assert.deepEqual([decide(ok, over).stop, decide(over, over).stop, decide(over, over).reason], [false, true, 'slow']);
  const bad = evaluate(baseline, samples(40, 503));
  const stopped = decide(bad, bad);
  assert.equal(stopped.stop, true);
  const badOnlyFirst = decide(bad, ok);
  assert.equal(badOnlyFirst.stop, false);
  // By day (CONTRACTS §4: 11:00-19:00 Asia/Kathmandu) the rule from before D-39 stands: 3x-slow in both measurements stops.
  assert.deepEqual([decide(slow, slow, true).stop, decide(slow, slow, true).reason], [true, 'slow']);
  assert.deepEqual([decide(slow, ok, true).stop, decide(ok, slow, true).stop, decide(ok, undefined, true).stop], [false, false, false]);
  assert.deepEqual([decide(bad, bad, true).stop, decide(bad, bad, true).reason], [true, 'non-2xx']);
  assert.deepEqual(['2026-12-05T05:14:59Z', '2026-12-05T05:15:00Z', '2026-12-05T13:14:59Z', '2026-12-05T13:15:00Z', '2026-12-05T23:00:00Z'].map(isDayWindow),
    [false, true, true, false, false], 'day window is 05:15-13:15 UTC');
});

test('override keeps the path', () => {
  assert.equal(probeUrl('https://dev.nepolive.com/api/docs/', 'http://127.0.0.1:9/'), 'http://127.0.0.1:9/api/docs/');
  assert.equal(probeUrl('https://dev.nepolive.com/api/docs/'), 'https://dev.nepolive.com/api/docs/');
});

test('every probe request opens its own connection and sends connection: close', async () => {
  const sockets = new Set<unknown>(), headers: (string | undefined)[] = [];
  const server = http.createServer((req, res) => { sockets.add(req.socket); headers.push(req.headers.connection); res.end('ok'); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const m = await measure(baseline, {requests: 4, gapMs: 0, timeoutMs: 5000, urlOverride: url});
    assert.equal(m.urls.every(u => u.n === 4 && u.non2xx === 0), true);
    assert.equal(headers.length, 24);
    assert.equal(sockets.size, 24, '24 requests on 24 distinct connections');
    assert.ok(headers.every(h => h === 'close'));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
  }
});

test('probes run strictly one at a time, round-robin over the URLs in file order', async () => {
  let inFlight = 0, max = 0;
  const paths: string[] = [];
  const server = http.createServer((req, res) => { inFlight++; max = Math.max(max, inFlight); paths.push(req.url!); setTimeout(() => { inFlight--; res.end('ok'); }, 5); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    await measure(baseline, {requests: 3, gapMs: 0, timeoutMs: 5000, urlOverride: `http://127.0.0.1:${(server.address() as AddressInfo).port}`});
    assert.equal(max, 1);
    assert.equal(paths.length, 18);
    assert.deepEqual(paths.slice(0, 6), baseline.urls.map(u => new URL(u.url).pathname));
    assert.deepEqual(paths.slice(6, 12), paths.slice(0, 6));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
  }
});

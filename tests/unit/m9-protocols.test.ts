import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {decideExperiment, percentile, summarizeLatencies} from '../../packages/contracts/src/index.ts';
import {envelopeFromNotification, EventBus} from '../../apps/coordinator/src/services/event-bus.ts';
import {leaseRelevant} from '../../apps/coordinator/src/routes/workers.ts';
import {parseLastEventId, sseFrame} from '../../apps/coordinator/src/routes/events.ts';
import {ADB_SERVER, adbSocketShell, encodeRequest, parseShellV2, shellCommand} from '../../packages/worker/src/android/adb-socket.ts';
import {DeviceTracker} from '../../packages/worker/src/android/adb.ts';
import {DeviceBroker, socketEligible} from '../../packages/worker/src/android/broker.ts';
import {parseStepSnapshot} from '../../packages/worker/src/android/flutter-bridge.ts';
import {checkSourceAst} from '../../scripts/arch-guard.ts';

test('trigger payloads map to typed SSE envelopes; unknown payloads are dropped', () => {
  assert.deepEqual(envelopeFromNotification('{"t":"job","id":"a","p":"b","s":"queued","l":"light","e":"web"}'),
    {type: 'job.updated', data: {id: 'a', projectId: 'b', status: 'queued', lane: 'light', engine: 'web'}});
  assert.equal(envelopeFromNotification('{"t":"job_event","id":7,"j":"x","k":"step","d":{"index":1}}')?.type, 'job.step');
  assert.equal(envelopeFromNotification('{"t":"decision_card","id":"c","op":"INSERT","s":"open"}')?.type, 'decision_card.created');
  assert.equal(envelopeFromNotification('{"t":"experiment","id":"e","k":"m9.x","s":"adopted"}')?.data.experimentKey, 'm9.x');
  assert.equal(envelopeFromNotification('{"t":"shell","cmd":"rm"}'), undefined);
  assert.equal(envelopeFromNotification('not json'), undefined);
});

test('EventBus ring buffer resumes, reports gaps, and waitFor always removes its listener', async () => {
  const bus = new EventBus(() => { throw Error('no db in unit tests'); }, 3);
  for (let i = 0; i < 5; i++) bus.publish('job.updated', {i});
  assert.deepEqual(bus.since(3)?.map(e => e.id), [4, 5]);
  assert.equal(bus.since(0), undefined, 'events 1-2 fell out of the ring: client must reconcile');
  assert.deepEqual(bus.since(5), []);
  const before = bus.listenerCount('event');
  const hit = bus.waitFor(e => e.data.i === 'go', 1000);
  bus.publish('job.updated', {i: 'other'});
  bus.publish('job.updated', {i: 'go'});
  assert.equal((await hit)?.data.i, 'go');
  assert.equal(await bus.waitFor(() => false, 10), undefined);
  const abort = new AbortController();
  const aborted = bus.waitFor(() => false, 10_000, abort.signal);
  abort.abort();
  assert.equal(await aborted, undefined);
  assert.equal(bus.listenerCount('event'), before);
});

test('lease wake filter: queued jobs of the lane, finished jobs and released leases; never other lanes', () => {
  const e = (type: string, data: any) => ({id: 1, at: 0, type, data});
  assert.equal(leaseRelevant(e('job.updated', {status: 'queued', lane: 'light'}), 'light'), true);
  assert.equal(leaseRelevant(e('job.updated', {status: 'queued', lane: 'heavy'}), 'light'), false);
  assert.equal(leaseRelevant(e('job.updated', {status: 'passed', lane: 'heavy'}), 'light'), true, 'a finished job may free a device lease');
  assert.equal(leaseRelevant(e('job.updated', {status: 'running'}), 'light'), false);
  assert.equal(leaseRelevant(e('lease.released', {}), 'heavy'), true);
  assert.equal(leaseRelevant(e('bus.reset', {}), 'heavy'), true);
  assert.equal(leaseRelevant(e('job.step', {}), 'heavy'), false);
});

test('SSE frames are single-line, redacted, and Last-Event-ID parsing is strict', () => {
  const frame = sseFrame({id: 9, at: 1, type: 'job.step', data: {note: 'line1\nline2 Bearer abc.def.ghi sk-live-1234567890abcdef'}});
  assert.equal(frame.split('\n').filter(l => l.startsWith('data:')).length, 1);
  assert.doesNotMatch(frame, /sk-live-1234567890abcdef|abc\.def\.ghi/);
  assert.deepEqual(parseLastEventId('deadbeef.42'), {epoch: 'deadbeef', seq: 42});
  for (const bad of ['42', 'deadbeef.-1', 'xyz.1', undefined, 'deadbeef.1\nid: 2']) assert.equal(parseLastEventId(bad), undefined);
});

test('keep-or-pivot: verdicts come from measured bars, regressions reject, owner-gated wins wait for review', () => {
  const bars = [{metric: 'p50', better: 'lower' as const, max: 300, minRelativeGain: 0.25}, {metric: 'errorRate', better: 'lower' as const, max: 0}];
  assert.equal(decideExperiment({p50: 1000, errorRate: 0}, {p50: 240, errorRate: 0}, bars).verdict, 'adopted');
  const flaky = decideExperiment({p50: 1000, errorRate: 0}, {p50: 200, errorRate: 0.02}, bars);
  assert.equal(flaky.verdict, 'rejected');
  assert.match(flaky.reason, /errorRate/);
  const small = decideExperiment({p50: 300, errorRate: 0}, {p50: 280, errorRate: 0}, bars);
  assert.equal(small.verdict, 'rejected', '7% gain misses the 25% bar');
  assert.equal(decideExperiment({p50: 1}, {}, [{metric: 'p50', better: 'lower'}]).verdict, 'rejected', 'unmeasured never passes');
  assert.equal(decideExperiment({a: 0.9}, {a: 0.95}, [{metric: 'a', better: 'higher', mustNotRegress: true}], {ownerGate: true}).verdict, 'candidate_ready');
  assert.equal(decideExperiment({a: 0.9}, {a: 0.8}, [{metric: 'a', better: 'higher', mustNotRegress: true}]).verdict, 'rejected');
  assert.equal(percentile([5, 1, 3], 50), 3);
  assert.equal(percentile([], 50), null);
  assert.deepEqual(summarizeLatencies([10, 20, 30, 40]), {n: 4, p50: 20, p95: 40, max: 40, mean: 25});
});

test('ADB smart-socket protocol: request framing, argv join identical to the CLI, shell v2 packet parsing', () => {
  assert.equal(encodeRequest('host:version').toString(), '000chost:version');
  assert.equal(shellCommand(['dumpsys', 'activity', 'activities']), 'dumpsys activity activities');
  const pkt = (id: number, s: string) => Buffer.concat([Buffer.from([id]), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(Buffer.byteLength(s)); return b; })(), Buffer.from(s)]);
  const whole = Buffer.concat([pkt(1, 'out'), pkt(2, 'err'), Buffer.from([3, 1, 0, 0, 0, 0])]);
  const {packets, rest} = parseShellV2(whole.subarray(0, whole.length - 2));
  assert.deepEqual(packets.map(p => [p.id, p.data.toString()]), [[1, 'out'], [2, 'err']]);
  assert.equal(rest.length, 4, 'incomplete exit packet is kept for the next chunk');
});

/** A fake ADB server speaking the smart-socket protocol: binds a serial, answers one shell v2 command. */
async function fakeAdbServer(handler: (cmd: string) => {stdout: string; code: number} | 'fail') {
  const seen: string[] = [];
  const server = net.createServer(sock => {
    let buf = Buffer.alloc(0);
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4) {
        const len = parseInt(buf.subarray(0, 4).toString(), 16);
        if (buf.length < 4 + len) return;
        const req = buf.subarray(4, 4 + len).toString();
        buf = buf.subarray(4 + len);
        seen.push(req);
        if (req.startsWith('host:transport:')) sock.write('OKAY');
        else if (req.startsWith('shell,v2,raw:')) {
          const r = handler(req.slice('shell,v2,raw:'.length));
          if (r === 'fail') {
            sock.end('FAIL' + 'device offline'.length.toString(16).padStart(4, '0') + 'device offline');
            return;
          }
          const out = Buffer.from(r.stdout);
          const head = Buffer.alloc(5);
          head[0] = 1;
          head.writeUInt32LE(out.length, 1);
          sock.write(Buffer.concat([Buffer.from('OKAY'), head, out, Buffer.from([3, 1, 0, 0, 0, r.code])]));
          sock.end();
        }
      }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return {server, seen, port: (server.address() as net.AddressInfo).port};
}

test('adbSocketShell talks the smart-socket protocol, redacts output, and marks only transport failures as fallback-able', async () => {
  const fake = await fakeAdbServer(cmd => (cmd.includes('offline') ? 'fail' : {stdout: `ran: ${cmd} token sk-live-1234567890abcdef`, code: 0}));
  const saved = ADB_SERVER.port;
  ADB_SERVER.port = fake.port;
  try {
    const r = await adbSocketShell('emulator-5554', ['dumpsys', 'battery'], {timeoutMs: 2000});
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^ran: dumpsys battery/);
    assert.doesNotMatch(r.stdout, /sk-live-1234567890abcdef/);
    assert.deepEqual(fake.seen.slice(0, 2), ['host:transport:emulator-5554', 'shell,v2,raw:dumpsys battery']);
    await assert.rejects(adbSocketShell('emulator-5554', ['offline'], {timeoutMs: 2000}), (e: any) => e.adbTransportError === false);
    await assert.rejects(adbSocketShell('bad serial;rm', ['x']), /Invalid device serial/);
  } finally {
    ADB_SERVER.port = saved;
    fake.server.close();
  }
  const closed = net.createServer();
  await new Promise<void>(r => closed.listen(0, '127.0.0.1', r));
  const port = (closed.address() as net.AddressInfo).port;
  await new Promise<void>(r => closed.close(() => r()));
  ADB_SERVER.port = port;
  try {
    await assert.rejects(adbSocketShell('emulator-5554', ['x'], {timeoutMs: 1000}), (e: any) => e.adbTransportError === true);
  } finally {
    ADB_SERVER.port = saved;
  }
});

test('socket transport keeps every DeviceBroker gate: refused commands never reach the socket', async () => {
  const fake = await fakeAdbServer(() => ({stdout: '', code: 0}));
  const saved = ADB_SERVER.port;
  ADB_SERVER.port = fake.port;
  try {
    const broker = new DeviceBroker('emulator-5554', 'com.nepolive.nepo_live.dev', undefined, undefined, {transport: 'socket'});
    for (const args of [['shell', 'settings', 'put', 'global', 'x', '1'], ['shell', 'pm', 'clear', 'com.android.settings'], ['shell', 'input', 'tap', '1', '2', ';reboot']])
      await assert.rejects(broker.adb(args), /Device command refused/);
    assert.equal(fake.seen.length, 0, 'nothing was sent for refused commands');
    assert.equal(broker.stats.socketCalls, 0);
  } finally {
    ADB_SERVER.port = saved;
    fake.server.close();
  }
});

/** A broker whose `exec` is scripted, to test the foreground cache without a device. */
function scriptedBroker(resumed: () => string) {
  const broker = new DeviceBroker('emulator-5554', 'com.nepolive.nepo_live.dev');
  const calls: string[][] = [];
  (broker as any).exec = async (args: string[]) => {
    calls.push(args);
    if (args[1] === 'dumpsys' && args[2] === 'activity') return {code: 0, stdout: `  topResumedActivity=ActivityRecord{1 u0 ${resumed()}/.MainActivity t1}`, stderr: ''};
    if (args[1] === 'dumpsys' && args[2] === 'window') return {code: 0, stdout: `mCurrentFocus=Window{2 u0 ${resumed()}/com.x.MainActivity}`, stderr: ''};
    return {code: 0, stdout: '', stderr: ''};
  };
  return {broker, calls, dumps: () => calls.filter(c => c[1] === 'dumpsys' && c[2] === 'activity').length};
}

test('foreground TTL cache: reused only for reads with no mutation since; every input re-verifies; failures never cache', async () => {
  let pkg = 'com.nepolive.nepo_live.dev';
  const {broker, dumps} = scriptedBroker(() => pkg);
  await broker.assertForegroundFresh(750);
  await broker.assertForegroundFresh(750);
  await broker.assertForegroundFresh(750);
  assert.equal(dumps(), 1, 'three reads inside the TTL cost one dumpsys');
  await broker.adb(['shell', 'input', 'tap', '10', '20']);
  assert.equal(dumps(), 2, 'the tap re-verified foreground itself');
  await broker.assertForegroundFresh(750);
  assert.equal(dumps(), 3, 'after a mutation the next read re-verifies');
  pkg = 'com.android.settings';
  broker.invalidateForeground();
  await assert.rejects(broker.assertForegroundFresh(750), /not the only resumed app/);
  await assert.rejects(broker.assertForegroundFresh(750), /not the only resumed app/, 'a failed check is never cached');
  await assert.rejects(broker.adb(['shell', 'input', 'tap', '1', '1']), /not the only resumed app/);
  pkg = 'com.nepolive.nepo_live.dev';
  await broker.assertForegroundFresh(0);
  await broker.assertForegroundFresh(0);
  assert.equal(dumps(), 8, 'ttl 0 restores M8 behavior (always dumpsys): 3 failed checks + 2 more');
});

test('stepSnapshot parsing is defensive and keeps lifecycle state', () => {
  const s = parseStepSnapshot({route: '/cart', devicePixelRatio: 2, viewport: {width: 360.4, height: 'x'}, nodes: [{id: 1}], lifecycleResumed: true, timestampMs: 5,
    uiHealth: {activeSpinners: {count: 1, samples: [{type: 'X', rect: [1, 2, 3, 4]}]}}});
  assert.equal(s.route, '/cart');
  assert.deepEqual(s.viewport, {width: 360, height: 0});
  assert.equal(s.uiHealth?.activeSpinners.count, 1);
  assert.equal(s.lifecycleResumed, true);
  const empty = parseStepSnapshot(null);
  assert.deepEqual(empty.nodes, []);
  assert.equal(empty.lifecycleResumed, null);
  assert.equal(empty.uiHealth, undefined);
});

test('DeviceTracker serves cached devices off the dispatch path and coalesces refreshes', async () => {
  let calls = 0;
  const tracker = new DeviceTracker(async () => {
    calls++;
    return [{id: 'emulator-5554', platform: 'android', kind: 'emulator', avdName: 'ta-small-phone', info: {status: 'connected', description: ''}}];
  }, 60_000);
  assert.equal((await tracker.current()).length, 1);
  await tracker.current();
  await tracker.current();
  assert.equal(calls, 1, 'reads after the first are served from cache');
  await Promise.all([tracker.refresh(), tracker.refresh()]);
  assert.equal(calls, 2, 'concurrent refreshes coalesce');
});

test('the uiautomator hierarchy dump never goes over the raw socket shell (it needs a terminal)', () => {
  assert.equal(socketEligible(['shell', '-tt', 'uiautomator', 'dump', '/dev/tty']), false);
  assert.equal(socketEligible(['shell', 'dumpsys', 'window', 'displays']), true);
  assert.equal(socketEligible(['shell', 'input', 'tap', '1', '2']), true);
  assert.equal(socketEligible(['logcat', '-d']), false);
});

test('arch guard: only DeviceBroker/adb.ts may import the ADB smart-socket transport', () => {
  const v = checkSourceAst('packages/worker/src/engines/flutter/bad.ts', `import {adbSocketShell} from '../../android/adb-socket.ts';\nexport const a = adbSocketShell;`);
  assert.ok(v.some(x => x.rule === 'adb-socket-chokepoint' && x.remediation.includes('DeviceBroker')));
  assert.equal(checkSourceAst('packages/worker/src/android/broker.ts', `import {adbSocketShell} from './adb-socket.ts';\nexport const a = adbSocketShell;`)
    .filter(x => x.rule === 'adb-socket-chokepoint').length, 0);
});

test('arch guard: the developer MCP cannot open listeners, spawn processes or import backend layers', () => {
  for (const bad of [`import net from 'node:net';`, `import http from 'node:http';`, `import {spawn} from 'node:child_process';`,
    `import {DeviceBroker} from '../../worker/src/android/broker.ts';`, `import {runtime} from '../../../apps/coordinator/src/config.ts';`, `import {adminApi} from '../../cli/src/api.ts';`]) {
    const v = checkSourceAst('packages/integrations/src/dev-mcp.ts', bad + '\nexport const x = 1;');
    assert.ok(v.some(x => x.rule === 'dev-mcp-boundary' || x.rule === 'single-process-runner'), bad);
  }
  assert.equal(checkSourceAst('packages/integrations/src/dev-mcp.ts', `import fs from 'node:fs';\nimport {z} from 'zod';\nimport {sessionStepSchema} from '../../contracts/src/index.ts';\nexport const x = [fs, z, sessionStepSchema];`)
    .filter(x => x.rule === 'dev-mcp-boundary').length, 0);
});

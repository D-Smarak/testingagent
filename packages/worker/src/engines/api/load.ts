import os from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {LOAD_CLASSES, LOAD_MAX_REQUESTS, type ApiLoad, type LoadSuite} from '../../../../contracts/src/index.ts';
import {availableMemoryBytes} from '../../platform/memory.ts';
import {fixtureControl} from '../../shared/fixture-reset.ts';
import {TargetClient} from '../../shared/http-client.ts';
import type {EngineContext} from '../types.ts';
import {apiSetup, finish, tokens, tryRequest} from './common.ts';

type Operation = ApiLoad['operations'][number];
type Answer = {at: number; ms: number; status: number};
type Query = {sql: string; calls?: number; ms: number; rowsRead?: number};
export type LoadTools = {
  send: (operation: Operation) => Promise<{status: number; ms: number}>;
  measure?: () => Promise<Record<string, unknown>>;
  queries?: () => Promise<Query[]>;
  grow?: (part: number) => Promise<unknown>;
  /** Why the test has to stop now: a neighbour suffers, or memory runs out. */
  trouble?: () => string | undefined;
  signal?: AbortSignal;
};
export type LoadVerdict = {operation: Operation; defectClass: string; status: 'passed' | 'failed' | 'blocked'; signature?: string; severity?: 'P1' | 'P2' | 'P3'; title?: string};
class Stop extends Error {}
const SAME = 'The app did not recover at all, so its errors are the same finding';

const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
export const percentile = (xs: number[], p: number) => (xs.length ? sorted(xs)[Math.min(xs.length - 1, Math.ceil(xs.length * p) - 1)]! : 0);
const median = (xs: number[]) => percentile(xs, 0.5);
/** No answer or a crash. 503 is an honest "too busy", 429 the app's own limit. */
const broken = (a: Pick<Answer, 'status'>) => a.status === 0 || (a.status >= 500 && a.status !== 503);
const good = (a: Pick<Answer, 'status'>) => a.status >= 200 && a.status < 300;
const share = (xs: Answer[], is: (a: Answer) => boolean) => (xs.length ? xs.filter(is).length / xs.length : 0);
const percent = (x: number) => `${Math.max(1, Math.round(x * 100))}%`;

/** Runs one suite. Knows nothing about jobs, so its rules can be tested against an app with planted faults. */
export async function runLoad(spec: ApiLoad, suite: LoadSuite, tools: LoadTools): Promise<{verdicts: LoadVerdict[]; report: Record<string, unknown>; stopped?: string}> {
  const operations = spec.operations.filter(o => !o.suites || o.suites.includes(suite));
  const verdicts: LoadVerdict[] = [], report: Record<string, unknown> = {suite};
  const answers = new Map<Operation, Answer[]>(operations.map(o => [o, []]));
  const calm = new Map<Operation, number>();
  const began = performance.now(), now = () => performance.now() - began;
  let sent = 0;

  const judge = (operation: Operation, defectClass: string, bad: false | {signature: string; title: string; severity: 'P1' | 'P2' | 'P3'}) =>
    verdicts.push(bad ? {operation, defectClass, status: 'failed', ...bad} : {operation, defectClass, status: 'passed'});
  const unknown = (operation: Operation, defectClass: string, title: string) => verdicts.push({operation, defectClass, status: 'blocked', title});
  const check = () => {
    tools.signal?.throwIfAborted();
    const why = tools.trouble?.() ?? (sent >= LOAD_MAX_REQUESTS ? `The limit of ${LOAD_MAX_REQUESTS} requests is reached` : undefined);
    if (why) throw new Stop(why);
  };
  const ask = async (o: Operation, into = answers.get(o)!): Promise<Answer> => {
    check();
    sent++;
    const at = now(), r = await tools.send(o), a = {at, ms: r.ms, status: r.status};
    into.push(a);
    return a;
  };
  /** So many people at once; each asks the next thing as soon as the answer is there. A very fast app gets a shorter time, not more requests. */
  const crowd = async (users: number, seconds: number, part = 1) => {
    const end = now() + seconds * 1000, last = sent + Math.floor(LOAD_MAX_REQUESTS * 0.9 * part) - users;
    await Promise.all(Array.from({length: users}, async (_, person) => {
      for (let i = person; now() < end && sent < last; i++) {
        const a = await ask(operations[i % operations.length]!);
        // A refused connection answers at once; without a pause one person would count as hundreds.
        if (!good(a)) await delay(50);
      }
    }));
  };
  /** Seconds until the app answers normally three times in a row, or undefined when it does not within the limit. */
  const recovery = async (o: Operation, limit: number) => {
    const from = now(), normal = Math.max(o.maxP95Ms, calm.get(o)! * 3);
    for (let inRow = 0; now() - from < limit * 1000; ) {
      const a = await ask(o, []);
      inRow = good(a) && a.ms <= normal ? inRow + 1 : 0;
      if (inRow === 3) return Math.round((now() - from) / 100) / 10;
      await delay(200);
    }
    return undefined;
  };
  const row = (o: Operation, xs: Answer[]) => ({path: o.path, requests: xs.length, p50: median(xs.map(a => a.ms)), p95: percentile(xs.map(a => a.ms), 0.95), broken: xs.filter(broken).length, busy: xs.filter(a => a.status === 503 || a.status === 429).length});
  const note = () => (report.operations = operations.map(o => row(o, answers.get(o)!)));
  /** The app's own request limit answered, so nothing was learned about the code behind it. */
  const limited = (o: Operation, classes: string[]) => {
    if (share(answers.get(o)!, a => a.status === 429) <= 0.05) return false;
    for (const c of classes) unknown(o, c, `GET ${o.path}: the app's own request limit answered (429), so the load did not reach the code`);
    return true;
  };

  try {
    for (const o of operations) {
      const first: Answer[] = [];
      for (let i = 0; i < 4; i++) await ask(o, first);
      if (!first.every(good)) {
        for (const c of LOAD_CLASSES[suite]) unknown(o, c, `GET ${o.path} answers ${first.find(a => !good(a))!.status || 'nothing'} without any load`);
        continue;
      }
      calm.set(o, median(first.slice(1).map(a => a.ms)));
    }
    operations.splice(0, operations.length, ...operations.filter(o => calm.has(o)));
    if (!operations.length) return {verdicts, report};
    report.withoutLoad = operations.map(o => ({path: o.path, ms: calm.get(o)}));

    if (suite === 'load') {
      await crowd(spec.load.users, spec.load.seconds);
      for (const o of operations) {
        if (limited(o, LOAD_CLASSES.load)) continue;
        const xs = answers.get(o)!, p95 = percentile(xs.filter(good).map(a => a.ms), 0.95), bad = share(xs, broken);
        judge(o, 'slow-under-load', p95 > o.maxP95Ms && {severity: 'P2', signature: 'p95 over the limit', title: `GET ${o.path} takes ${p95} ms (95 of 100) with ${spec.load.users} people at once; ${calm.get(o)} ms alone, at most ${o.maxP95Ms} ms wanted`});
        judge(o, 'errors-under-load', bad > 0.01 && {severity: 'P1', signature: 'errors', title: `GET ${o.path} fails for ${percent(bad)} of the requests with ${spec.load.users} people at once`});
      }
    }

    if (suite === 'stress') {
      for (const part of [0.25, 0.5, 0.75, 1]) await crowd(Math.max(1, Math.round(spec.stress.users * part)), spec.stress.stepSeconds, 0.25);
      const back: Record<string, unknown> = report.recoverySeconds = {} as Record<string, unknown>;
      for (const o of operations) {
        const xs = answers.get(o)!, bad = share(xs, broken), seconds = await recovery(o, spec.stress.recoverySeconds);
        back[o.path] = seconds ?? null;
        judge(o, 'no-recovery-after-overload', seconds === undefined && {severity: 'P1', signature: 'still broken', title: `GET ${o.path} does not answer normally again within ${spec.stress.recoverySeconds} seconds after an overload`});
        if (seconds === undefined) unknown(o, 'errors-under-stress', SAME);
        else if (!limited(o, ['errors-under-stress'])) judge(o, 'errors-under-stress', bad > 0.05 && {severity: 'P2', signature: 'errors', title: `GET ${o.path} crashes for ${percent(bad)} of the requests with up to ${spec.stress.users} people, instead of answering slowly or "busy"`});
      }
    }

    if (suite === 'spike') {
      for (const o of operations) {
        await delay(1500);
        await Promise.all(Array.from({length: spec.spike.requests}, () => ask(o)));
        const xs = answers.get(o)!, bad = share(xs, broken), seconds = await recovery(o, spec.spike.recoverySeconds);
        if (seconds === undefined) unknown(o, 'errors-in-spike', SAME);
        else if (!limited(o, ['errors-in-spike'])) judge(o, 'errors-in-spike', bad > 0.01 && {severity: 'P2', signature: 'errors', title: `GET ${o.path} fails for ${percent(bad)} of ${spec.spike.requests} requests in the same moment`});
        judge(o, 'slow-after-spike', seconds === undefined && {severity: 'P2', signature: 'still slow', title: `GET ${o.path} is not back to normal ${spec.spike.recoverySeconds} seconds after ${spec.spike.requests} requests at once`});
      }
    }

    if (suite === 'soak') {
      const samples: {at: number; numbers: Record<string, number>}[] = [];
      const sample = async () => {
        if (!tools.measure) return;
        const raw = await tools.measure();
        samples.push({at: now(), numbers: Object.fromEntries(Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === 'number'))});
      };
      const steady = async (seconds: number) => {
        const from = now(), count = Math.ceil(seconds * spec.soak.perSecond), running = new Set<Promise<unknown>>();
        const every = Math.max(1, Math.floor(count / 20));
        let failure: unknown;
        for (let i = 0; i < count; i++) {
          if (failure) throw failure;
          const wait = from + (i * 1000) / spec.soak.perSecond - now();
          if (wait > 0) await delay(wait);
          if (i % every === 0) await sample();
          const p: Promise<unknown> = ask(operations[i % operations.length]!).catch(e => { failure = e; }).finally(() => running.delete(p));
          running.add(p);
        }
        await Promise.all(running);
        if (failure) throw failure;
        await sample();
      };
      /** Grows through the whole time, not only while the app warms up. */
      const growing = (key: string, from = 0) => {
        const xs = samples.slice(from).map(s => s.numbers[key]).filter((x): x is number => x !== undefined), n = Math.floor(xs.length / 3);
        if (n < 2) return undefined;
        const parts = [xs.slice(0, n), xs.slice(n, -n), xs.slice(-n)].map(median) as [number, number, number];
        const step = [parts[1] - parts[0], parts[2] - parts[1]] as const;
        return step[0] > 0 && step[1] > step[0] * 0.4 && parts[2] > Math.max(parts[0] * 1.15, parts[0] + 1) ? {from: parts[0], to: parts[2]} : undefined;
      };
      await steady(spec.soak.seconds);
      const keys = [...new Set(samples.flatMap(s => Object.keys(s.numbers)))];
      let suspects = keys.filter(k => growing(k));
      if (suspects.length) {
        // A cache fills and then stops; a leak goes on.
        const middle = Math.floor(samples.length / 2);
        await steady(spec.soak.seconds / 2);
        suspects = suspects.filter(k => growing(k, middle));
      }
      report.samples = samples;
      const first = operations[0]!;
      if (!tools.measure) unknown(first, 'memory-growth', 'The target declares no `load.measure`, so growth could not be looked at');
      else judge(first, 'memory-growth', suspects.length > 0 && (() => {
        const g = growing(suspects[0]!)!;
        return {severity: 'P2' as const, signature: suspects.join(', '), title: `${suspects.join(', ')} grows all the time: ${suspects[0]} from ${g.from} to ${g.to} after ${sent} requests`};
      })());
      for (const o of operations) {
        if (limited(o, ['slower-over-time', 'errors-in-soak'])) continue;
        const xs = answers.get(o)!, n = Math.floor(xs.length / 3), early = median(xs.slice(0, n).map(a => a.ms)), late = median(xs.slice(-n).map(a => a.ms)), bad = share(xs, broken);
        judge(o, 'slower-over-time', late > early * 2 && late - early > 30 && {severity: 'P2', signature: 'slower', title: `GET ${o.path} became slower with time: ${early} ms at first, ${late} ms at the end, at the same pace`});
        judge(o, 'errors-in-soak', bad > 0.005 && {severity: 'P2', signature: 'errors', title: `GET ${o.path} failed for ${percent(bad)} of the requests at a calm, steady pace`});
      }
    }

    if (suite === 'capacity') {
      const c = spec.capacity;
      if (c.grow) for (let part = 0; part < c.growParts; part++) { check(); await tools.grow?.(part); }
      const perAnswer = 5;
      const ran: Record<string, unknown>[] = [];
      for (const o of operations) {
        if (!tools.queries) {
          for (const k of ['slow-query', 'many-queries']) unknown(o, k, 'The target declares no `load.queries`, so the statements behind an answer could not be seen');
          continue;
        }
        await ask(o, []);
        const before = new Map((await tools.queries()).map(q => [q.sql, q]));
        for (let i = 0; i < perAnswer; i++) await ask(o, []);
        const used = (await tools.queries()).map(q => {
          const was = before.get(q.sql);
          return {sql: q.sql, calls: ((q.calls ?? 1) - (was?.calls ?? (was ? 1 : 0))) / perAnswer, ms: (q.ms - (was?.ms ?? 0)) / perAnswer, rows: ((q.rowsRead ?? 0) - (was?.rowsRead ?? 0)) / perAnswer};
        }).filter(q => q.calls > 0);
        const count = Math.round(used.reduce((n, q) => n + q.calls, 0)), worst = [...used].sort((a, b) => b.ms - a.ms);
        ran.push({path: o.path, queries: count, slowest: worst.slice(0, 5)});
        const slow = worst.find(q => q.ms > c.maxQueryMs || q.rows > c.maxRowsRead), often = [...used].sort((a, b) => b.calls - a.calls)[0];
        const table = (sql: string) => /\b(?:from|update|into)\s+["`]?([a-z0-9_.]+)/i.exec(sql)?.[1] ?? sql.slice(0, 40);
        judge(o, 'slow-query', !!slow && {severity: 'P2', signature: table(slow.sql), title: `GET ${o.path}: a statement on ${table(slow.sql)} costs ${Math.round(slow.ms)} ms${slow.rows ? ` and reads ${Math.round(slow.rows)} rows` : ''} per answer: ${slow.sql.replace(/\s+/g, ' ').slice(0, 90)}`});
        judge(o, 'many-queries', count > c.maxQueries && {severity: 'P2', signature: table(often!.sql), title: `GET ${o.path} runs ${count} statements per answer (at most ${c.maxQueries} wanted); ${Math.round(often!.calls)} times: ${often!.sql.replace(/\s+/g, ' ').slice(0, 90)}`});
      }
      report.statements = ran;
      const from = now();
      await crowd(c.users, 5);
      const all = operations.flatMap(o => answers.get(o)!).filter(a => a.at >= from), rate = Math.round(all.filter(good).length / ((now() - from) / 1000) * 10) / 10;
      report.perSecond = rate;
      if (c.neededPerSecond !== undefined && !limited(operations[0]!, ['below-needed-capacity']))
        judge(operations[0]!, 'below-needed-capacity', rate < c.neededPerSecond && {severity: 'P2', signature: 'rate', title: `The app answers ${rate} requests a second with ${c.users} people at once; ${c.neededPerSecond} are needed`});
    }
    note();
    return {verdicts, report: {...report, requests: sent}};
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    note();
    return {verdicts, report: {...report, requests: sent}, stopped: e.message};
  }
}

/** Percent of this machine's processors in use since the last call. */
function busyMeter() {
  const read = () => os.cpus().reduce((n, c) => ({idle: n.idle + c.times.idle, all: n.all + Object.values(c.times).reduce((a, b) => a + b, 0)}), {idle: 0, all: 0});
  let last = read();
  return () => {
    const next = read(), all = next.all - last.all, idle = next.idle - last.idle;
    last = next;
    return all ? Math.round(100 * (1 - idle / all)) : 0;
  };
}

/** Looks after the other apps on this machine once a second. */
function guardHost(spec: ApiLoad) {
  const late = new Map<string, number>(), last = new Map<string, number>();
  let trouble: string | undefined, closed = false;
  const look = async () => {
    if (availableMemoryBytes() < spec.minFreeMb * 1024 * 1024) trouble ??= `Less than ${spec.minFreeMb} MB memory is available on this machine`;
    await Promise.all(spec.watch.map(async w => {
      const from = performance.now();
      const ok = await fetch(w.url, {signal: AbortSignal.timeout(w.maxMs * 3)}).then(async r => (await r.body?.cancel(), r.status < 500), () => false);
      const ms = ok ? performance.now() - from : Infinity;
      last.set(w.name, ms);
      late.set(w.name, ms > w.maxMs ? (late.get(w.name) ?? 0) + 1 : 0);
      if (ms > w.maxMs * 3 || late.get(w.name)! >= 2) trouble ??= `${w.name}, another app on this machine, ${ok ? `answers in ${Math.round(ms)} ms` : 'does not answer'}`;
    }));
  };
  const watching = (async () => { while (!closed) { await look(); await delay(1000); } })();
  return {
    trouble: () => trouble,
    easy: () => spec.watch.every(w => (last.get(w.name) ?? Infinity) <= w.maxMs / 2),
    forget: () => { trouble = undefined; late.clear(); },
    close: async () => { closed = true; await watching; },
  };
}

/** Repeats declared reads with many people at once, for a long time, or all in one moment. */
export async function apiLoad(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {env, target, client, dir, assertions, pass, fail, block} = apiSetup(job, signal, ctx);
  const suite = job.input?.suite as LoadSuite, spec = target.load as ApiLoad | undefined;
  const end = (report: unknown, summary: string, blocked?: string) => finish(dir, 'load-report.json', report, client, assertions, summary, {target: target.id, suite}, blocked);
  if (!spec) return end({}, '', 'The API target declares no `load`');
  if (!LOAD_CLASSES[suite]) return end({}, '', `Unknown load suite ${suite}`);
  const operations = spec.operations.filter(o => !o.suites || o.suites.includes(suite));
  if (!operations.length) return end({}, '', `No operation is declared for ${suite}`);
  const {missing} = await tokens(job, client, [...new Set(operations.flatMap(o => o.role ?? []))]);
  if (missing.length) return end({missing}, '', `No session for ${missing.join(', ')}`);

  const many = new TargetClient(env.config.origin, job, {guard: ctx.guard, signal, connections: 128});
  for (const [role, headers] of client.credentialHeaders) many.credentialHeaders.set(role, headers);
  const {tokens: sessions} = await tokens(job, many, [...new Set(operations.flatMap(o => o.role ?? []))]);
  const control = (action: string, args: Record<string, unknown> = {}) => fixtureControl(job, action, args, signal);
  const numbers = (from: {path: string} | {control: true} | undefined, action: string) => from && (async () =>
    'path' in from ? (await client.request('GET', from.path, {parallel: true})).json : await control(action));
  const queries = numbers(spec.queries, 'queries');
  const host = guardHost(spec), busy = busyMeter();
  try {
    let waited = 0;
    for (let inRow = 0; spec.calmBelow < 100 && inRow < 3; waited++) {
      if (waited >= 90) return await end({waited}, '', 'This machine did not become calm within 90 seconds');
      await delay(1000, undefined, {signal});
      inRow = busy() < spec.calmBelow && host.easy() ? inRow + 1 : 0;
    }
    host.forget();
    const {verdicts, report, stopped} = await runLoad(spec, suite, {
      send: async o => { const r = await tryRequest(many, 'GET', o.path, {token: o.role && sessions[o.role], identity: o.role, parallel: true}); return {status: r.status, ms: r.ms}; },
      measure: numbers(spec.measure, 'measure'),
      queries: queries && (async () => (await queries())?.items ?? []),
      grow: part => control('grow', {...spec.capacity.grow, part}),
      trouble: host.trouble, signal,
    });
    for (const v of verdicts) {
      const probe = {surface: 'api' as const, location: 'GET ' + v.operation.path.split('?')[0], deviceProfile: v.operation.role ?? 'visitor', defectClass: v.defectClass};
      if (v.status === 'passed') pass(probe);
      else if (v.status === 'failed') fail(probe, v.severity, v.signature!, v.title!);
      else block(probe, v.title!);
    }
    return await end({...report, secondsUntilCalm: waited, stopped}, `${suite[0]!.toUpperCase() + suite.slice(1)} test, ${report.requests} requests`, stopped && !verdicts.some(v => v.status === 'failed') ? `Stopped: ${stopped}` : undefined);
  } finally {
    await host.close();
    await many.close();
  }
}

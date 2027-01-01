import {setTimeout as delay} from 'node:timers/promises';
import {FAULT_CLASSES, fillTemplate, jsonPath, type ApiFaults, type ApiScenario, type FaultSuite, type NetworkAction} from '../../../../contracts/src/index.ts';
import {evidence} from '../../runtime.ts';
import {fixtureControl} from '../../shared/fixture-reset.ts';
import {redactText} from '../../shared/redact.ts';
import type {EngineContext} from '../types.ts';
import {findTextLeaks} from '../web/page-oracles.ts';
import type {WeakAnswer, WeakTry} from '../web/pages.ts';
import {apiSetup, finish, tokens, tryRequest} from './common.ts';
import {pageBrowser, pageRolesOf, rolesOf, runScenario, type ScenarioResult, type ScenarioTools} from './scenario.ts';

type Read = {path: string; role?: string};
export type Seen = {status: number; ms: number; text: string};
type Severity = 'P1' | 'P2' | 'P3';
export type FaultVerdict = {location: string; profile: string; defectClass: string; status: 'passed' | 'failed' | 'blocked'; signature?: string; severity?: Severity; title?: string};
export type FaultRun = {verdicts: FaultVerdict[]; report: Record<string, unknown>};
type Base = {
  /** One GET. No answer within `timeoutMs` is status 0. */
  read: (r: Read, timeoutMs: number) => Promise<Seen>;
  /** `fixtures.control` of the environment. */
  control: (action: string, args?: Record<string, unknown>) => Promise<any>;
  pollMs?: number; signal?: AbortSignal;
  /** How long a restored app may take to answer. */
  restartSeconds?: number;
};

const good = (s: {status: number}) => s.status >= 200 && s.status < 300;
const message = (e: unknown) => redactText(String((e as Error)?.message ?? e)).slice(0, 160);
const INTERNALS = /SQLSTATE\[?\w*|could not connect to server|connection refused|ECONNREFUSED|stack ?trace|Traceback \(most recent|\bat [\w.$/\\]+:\d+:\d+|#\d+ \/[\w./-]+\.\w+\(\d+\)/i;
/** Text that only a developer should see: a library's message, a file name, a statement. */
export const internalsIn = (text: string): string | undefined => INTERNALS.exec(text)?.[0].slice(0, 80) ?? findTextLeaks(text)[0];

function book() {
  const verdicts: FaultVerdict[] = [];
  const at = (location: string, profile: string) => ({
    pass: (...classes: string[]) => { for (const defectClass of classes) verdicts.push({location, profile, defectClass, status: 'passed'}); },
    fail: (defectClass: string, severity: Severity, signature: string, title: string) => void verdicts.push({location, profile, defectClass, status: 'failed', severity, signature: redactText(signature).slice(0, 200), title: redactText(title)}),
    block: (title: string, ...classes: string[]) => { for (const defectClass of classes) verdicts.push({location, profile, defectClass, status: 'blocked', title: redactText(title)}); },
  });
  return {verdicts, at};
}
/** Asks until every read answers 2xx. Returns those that still do not. */
async function healthy(reads: Read[], seconds: number, tools: Base): Promise<{read: Read; seen: Seen}[]> {
  let open = reads.map(read => ({read, seen: {status: 0, ms: 0, text: ''} as Seen}));
  for (const end = Date.now() + seconds * 1000; ;) {
    for (const o of open) o.seen = await tools.read(o.read, 10_000);
    open = open.filter(o => !good(o.seen));
    if (!open.length || Date.now() >= end) return open;
    await delay(Math.min(tools.pollMs ?? 1000, Math.max(1, end - Date.now())), undefined, {signal: tools.signal});
  }
}

export type WorkRun = (id: string, before: (phase: 'given' | 'when' | 'then') => Promise<void>) => Promise<Pick<ScenarioResult, 'result' | 'reason' | 'steps'>>;
/** Takes one service away at a time and looks at what a user gets, during the outage and after it. */
export async function runChaos(spec: NonNullable<ApiFaults['chaos']>, tools: Base & {work: WorkRun}): Promise<FaultRun> {
  const {verdicts, at} = book(), rows: unknown[] = [], limit = spec.maxAnswerMs;
  for (const f of spec.faults) {
    const how = f.mode === 'frozen' ? 'does not answer' : 'is down', profile = `${f.service}-${f.mode}`;
    let on = false;
    const begin = async () => { on = true; await tools.control('fault', {service: f.service, mode: f.mode}); };
    // Also after an aborted job: a fault must never outlive the test.
    const end = async () => { if (!on) return; await tools.control('fault', {service: f.service, mode: 'off'}); on = false; };
    const place = (r: Read) => at('GET ' + r.path.split('?')[0], `${profile}${r.role ? ` ${r.role}` : ''}`);
    try {
      const sick = await healthy(f.reads, 5, tools), reads = f.reads.filter(r => !sick.some(s => s.read === r));
      for (const s of sick) place(s.read).block(`GET ${s.read.path} answers ${s.seen.status || 'nothing'} before the fault, so nothing can be judged`, 'no-graceful-degradation');
      if (reads.length) {
        await begin();
        for (const r of reads) {
          tools.signal?.throwIfAborted();
          const seen = await tools.read(r, limit + 5000), v = place(r), late = seen.ms > limit, name = `GET ${r.path.split('?')[0]}`;
          rows.push({fault: profile, path: r.path, during: r.during, status: seen.status, ms: seen.ms});
          if (late) v.fail('hangs-in-outage', 'P2', 'no answer in time', `${name} gives no answer within ${Math.round(limit / 1000)} s while ${f.service} ${how}`);
          else v.pass('hangs-in-outage');
          if (r.during === 'works') {
            if (!late && !good(seen)) v.fail('no-graceful-degradation', 'P1', `answers ${seen.status}`, `${name} answers ${seen.status || 'nothing'} while ${f.service} ${how}, although it does not need it`);
            else if (!late) v.pass('no-graceful-degradation');
          } else if (!late && seen.status === 0) v.fail('no-graceful-degradation', 'P1', 'connection closed', `${name} closes the connection without an answer while ${f.service} ${how}`);
          else if (!late && good(seen)) v.fail('outage-not-reported', 'P2', `answers ${seen.status}`, `${name} answers ${seen.status} as if all were well while ${f.service} ${how}`);
          else if (!late) v.pass('outage-not-reported');
          const leak = internalsIn(seen.text);
          if (leak && !good(seen)) v.fail('internals-shown-in-outage', 'P2', leak, `${name} shows internals while ${f.service} ${how}: "${leak}"`);
          else if (seen.text) v.pass('internals-shown-in-outage');
        }
        await end();
        const still = await healthy(reads, spec.recoverySeconds, tools);
        for (const r of reads) {
          const s = still.find(x => x.read === r);
          if (s) place(r).fail('no-recovery-after-outage', 'P1', 'still broken', `GET ${r.path.split('?')[0]} still answers ${s.seen.status || 'nothing'} ${spec.recoverySeconds} s after ${f.service} is back`);
          else place(r).pass('no-recovery-after-outage');
        }
      }
      for (const id of f.work) {
        tools.signal?.throwIfAborted();
        const v = at(id, profile);
        let began = false;
        const r = await tools.work(id, async phase => {
          if (phase === 'when') { began = true; await begin(); }
          if (phase === 'then') { await end(); await healthy(reads, spec.recoverySeconds, tools); }
        });
        await end();
        rows.push({fault: profile, work: id, result: r.result, reason: r.reason});
        if (!began) v.block(`${id}: ${r.reason ?? 'the fault never began'}`, 'work-lost-in-outage');
        else if (r.result === 'met') v.pass('work-lost-in-outage');
        else if (r.result === 'broken' && r.steps.at(-1)?.phase !== 'when') v.fail('work-lost-in-outage', 'P1', r.reason ?? 'not done', `${id}: accepted while ${f.service} ${how}, but afterwards: ${r.reason}`);
        else v.block(`${id}: ${r.reason ?? 'no answer'} while ${f.service} ${how}`, 'work-lost-in-outage');
      }
    } finally {
      await end();
    }
  }
  return {verdicts, report: {faults: rows}};
}

/** Saves the data, loses it, brings it back, and compares. */
export async function runBackup(spec: NonNullable<ApiFaults['backup']>, tools: Base): Promise<FaultRun> {
  const {verdicts, at} = book(), report: Record<string, unknown> = {}, whole = at('backup', 'data');
  /** Every part of the data under its name; a part that gives no answer is undefined. */
  const look = async () => {
    const parts = new Map<string, string | undefined>();
    for (const r of spec.reads) { const seen = await tools.read(r, 30_000); parts.set(`GET ${r.path}${r.role ? ` as ${r.role}` : ''}`, good(seen) ? seen.text : undefined); }
    if (spec.state) for (const [name, value] of Object.entries(await tools.control('state').catch(() => ({})) ?? {})) parts.set(name, JSON.stringify(value));
    return parts;
  };
  const first = await look(), second = await look();
  // A part that changes by itself cannot show whether the restore is complete.
  const firm = [...first].filter(([name, value]) => value !== undefined && second.get(name) === value).map(([name]) => name);
  for (const name of first.keys()) if (!firm.includes(name)) at(name, 'data').block(`${name} ${first.get(name) === undefined ? 'gives no answer' : 'changes by itself'}, so it cannot be compared`, 'restore-incomplete');
  if (!firm.length) return {verdicts, report: {...report, compared: 0}};
  try {
    report.backup = await tools.control('backup');
    whole.pass('backup-failed');
  } catch (e) {
    whole.fail('backup-failed', 'P1', 'backup failed', `The backup failed: ${message(e)}`);
    return {verdicts, report};
  }
  await tools.control('wipe');
  const gone = await look(), kept = firm.filter(name => gone.get(name) === first.get(name));
  // What survived the loss says nothing about the backup.
  for (const name of kept) at(name, 'data').block(`${name} is still there after the data was lost, so it proves nothing`, 'restore-incomplete');
  const began = performance.now();
  try {
    await tools.control('restore');
    whole.pass('restore-failed');
  } catch (e) {
    whole.fail('restore-failed', 'P1', 'restore failed', `The backup could not be restored: ${message(e)}`);
    return {verdicts, report};
  }
  report.restoreMs = Math.round(performance.now() - began);
  const broken = await healthy(spec.usable, tools.restartSeconds ?? 60, tools), after = await look();
  for (const name of firm) if (!kept.includes(name)) {
    if (after.get(name) === first.get(name)) at(name, 'data').pass('restore-incomplete');
    else at(name, 'data').fail('restore-incomplete', 'P1', 'differs', `${name} is ${after.get(name) === undefined ? 'missing' : 'different'} after the restore`);
  }
  for (const r of spec.usable) {
    const v = at('GET ' + r.path.split('?')[0], r.role ?? 'visitor'), s = broken.find(b => b.read === r);
    if (s) v.fail('broken-after-restore', 'P1', `answers ${s.seen.status}`, `GET ${r.path} answers ${s.seen.status || 'nothing'} with the restored data`);
    else v.pass('broken-after-restore');
  }
  return {verdicts, report: {...report, compared: firm.length - kept.length}};
}

export type NetworkTools = {
  /** Runs the steps of `given` and returns the values they keep. */
  prepare: (action: NetworkAction) => Promise<Record<string, unknown>>;
  weak: (attempt: WeakTry, label: string) => Promise<WeakAnswer>;
  json: (r: Read) => Promise<unknown>;
  clear: () => Promise<unknown>; signal?: AbortSignal;
};
const counted = (json: unknown, field: string): number => {
  const value = jsonPath(json, field), n = Array.isArray(value) ? value.length : typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw Error(`${field} is neither a number nor a list`);
  return n;
};
/** Presses a button while the connection fails and looks at what the user is told, and at what was really done. */
export async function runNetwork(spec: NonNullable<ApiFaults['network']>, tools: NetworkTools): Promise<FaultRun> {
  const {verdicts, at} = book(), rows: unknown[] = [];
  for (const raw of spec.actions) for (const condition of [...raw.conditions, ...(raw.remembers && raw.conditions.includes('lost-answer') ? ['lost-refresh' as const] : [])]) {
    tools.signal?.throwIfAborted();
    const v = at(raw.page, `${raw.viewport} ${raw.name}`), offline = condition === 'offline';
    const classes = offline ? ['stuck-when-offline', 'silent-when-offline', 'false-success-offline', 'input-lost-offline', 'no-recovery-online']
      : condition === 'lost-answer' ? ['stuck-after-lost-answer', 'silent-after-lost-answer', 'done-twice'] : ['forgotten-after-lost-answer'];
    const where = offline ? `${raw.name} without a connection` : `${raw.name} when the answer is lost`;
    try {
      const a = fillTemplate({open: raw.open, press: raw.press, again: raw.again, call: raw.call, count: raw.count, remembers: raw.remembers}, await tools.prepare(raw)) as Pick<NetworkAction, 'open' | 'press' | 'again' | 'call' | 'count' | 'remembers'>;
      const count = async () => a.count && counted(await tools.json(a.count), a.count.field);
      const before = await count();
      const w = await tools.weak({role: raw.role, viewport: raw.viewport, open: a.open, press: a.press, again: a.again, call: a.call, condition, remembers: a.remembers, seconds: spec.tellsWithinSeconds}, `${raw.name}-${condition}`);
      const after = await count(), times = before === undefined || after === undefined ? undefined : (after - before) / a.count!.by;
      rows.push({action: raw.name, condition, times, ...w, screenshot: undefined});
      if (!offline && !(w.hidden! >= 200 && w.hidden! < 400)) { v.block(`${where}: the server refused the work (${w.hidden || 'no answer'}), so nothing can be judged`, ...classes); continue; }
      if (condition === 'lost-refresh') {
        if (w.remembered) v.pass('forgotten-after-lost-answer');
        else v.fail('forgotten-after-lost-answer', 'P2', raw.name, `${where}: after a refresh the page does not show that it was done`);
        continue;
      }
      const end = offline ? 'when-offline' : 'after-lost-answer', quiet = !w.unusable && !w.told && !w.claimed;
      if (quiet && w.busy) v.fail(`stuck-${end}`, 'P2', raw.name, `${where}: after ${spec.tellsWithinSeconds} s the page still says "${w.busy}"`);
      else v.pass(`stuck-${end}`);
      if (quiet && !w.busy && w.other) v.block(`${where}: the page says "${w.other}"; a person has to judge whether that explains it`, `silent-${end}`);
      else if (quiet && !w.busy) v.fail(`silent-${end}`, 'P2', raw.name, `${where}: the page tells the user nothing`);
      else v.pass(`silent-${end}`);
      if (offline) {
        if (w.claimed && !w.told) v.fail('false-success-offline', 'P1', w.claimed, `${where}: the page says "${w.claimed}"`);
        else v.pass('false-success-offline');
        if (w.lost.length) v.fail('input-lost-offline', 'P2', w.lost.join(', '), `${where}: what was typed is gone from ${w.lost.join(', ')}`);
        else v.pass('input-lost-offline');
        const status = w.retry?.status;
        if (status === undefined || status >= 400 || times === 0) v.fail('no-recovery-online', 'P2', raw.name, `${where}: with the connection back ${!w.retry?.pressed && status === undefined ? 'there is no button to go on' : status === undefined ? 'the button sends nothing' : status >= 400 ? `the server answers ${status}` : 'the work is still not done'}`);
        else v.pass('no-recovery-online');
      }
      if (times !== undefined && times > 1) v.fail('done-twice', 'P1', raw.name, `${where}: trying again did the work ${times} times`);
      else if (!offline && times === 1) v.pass('done-twice');
      else if (!offline) v.block(`${where}: the count changed by ${times} times the expected amount`, 'done-twice');
    } catch (e) {
      if (tools.signal?.aborted) throw e;
      v.block(`${where}: ${message(e)}`, ...classes);
    } finally {
      await tools.clear();
    }
  }
  return {verdicts, report: {actions: rows}};
}

/** Breaks something on purpose, looks at what a user gets, and puts it back. */
export async function apiFaults(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const setup = apiSetup(job, signal, ctx), {target, client, dir, assertions, pass, fail, block} = setup;
  const suite = job.input?.suite as FaultSuite, spec = target.faults as ApiFaults | undefined;
  const end = (report: unknown, summary: string, blocked?: string) => finish(dir, 'faults-report.json', report, client, assertions, summary, {target: target.id, suite}, blocked);
  if (!FAULT_CLASSES[suite]) return end({}, '', `Unknown fault suite ${suite}`);
  const chaos = suite === 'chaos-failover' ? spec?.chaos : undefined, backup = suite === 'backup-recovery' ? spec?.backup : undefined, network = suite === 'network-condition' ? spec?.network : undefined;
  if (!chaos && !backup && !network) return end({}, '', `The API target declares nothing for ${suite}`);
  const scenarios = ((target.scenarios ?? []) as ApiScenario[]).filter(s => chaos?.faults.some(f => f.work.includes(s.id)));
  const unknown = chaos?.faults.flatMap(f => f.work).find(id => !scenarios.some(s => s.id === id));
  if (unknown) return end({}, '', `There is no scenario ${unknown}`);
  /** The steps before a network action, run as a scenario that has nothing else. */
  const given = (a: NetworkAction) => ({id: 'prepare', suite: 'functional', requirement: a.name, source: 'faults', severity: 'P2', given: a.given, when: [], then: [], checks: []}) as unknown as ApiScenario;
  const reads: Read[] = [...chaos?.faults.flatMap(f => f.reads) ?? [], ...backup?.reads ?? [], ...backup?.usable ?? [], ...network?.actions.flatMap(a => a.count ?? []) ?? []];
  const roles = [...new Set([...reads.flatMap(r => r.role ?? []), ...scenarios.flatMap(rolesOf), ...network?.actions.flatMap(a => rolesOf(given(a))) ?? []])];
  const {tokens: sessions, missing} = await tokens(job, client, roles);
  if (missing.length) return end({missing}, '', `No session for ${missing.join(', ')}`);
  const browser = pageBrowser(job, setup, [...new Set([...scenarios.flatMap(pageRolesOf), ...network?.actions.flatMap(a => a.role ?? []) ?? []])], signal);
  const ask = (r: Read, timeoutMs: number) => tryRequest(client, 'GET', r.path, {token: r.role && sessions[r.role], identity: r.role ?? 'anon', timeoutMs});
  const base: Base = {
    signal,
    read: async (r, timeoutMs) => { const from = performance.now(), a = await ask(r, timeoutMs); return {status: a.status, text: a.text, ms: Math.round(performance.now() - from)}; },
    // Ending a fault must work in a job that was told to stop.
    control: (action, args = {}) => fixtureControl(job, action, args, action === 'fault' && args.mode === 'off' ? undefined : signal),
  };
  const silent = {client, assertions: [], pass: () => 0, fail: () => 0, block: () => 0};
  const scenario = (s: ApiScenario, more: ScenarioTools) => runScenario(s, silent, sessions, {signal, page: target.pages && browser.page, control: (action, args) => base.control(action, args), race: job.environment?.safety?.allowRace === true, ...more});
  try {
    const {verdicts, report} = chaos ? await runChaos(chaos, {...base, work: (id, before) => scenario(scenarios.find(s => s.id === id)!, {before})})
      : backup ? await runBackup(backup, base)
      : await runNetwork(network!, {
        signal, clear: () => browser.clear().catch(() => {}), weak: browser.weak,
        json: async r => { const a = await ask(r, 30_000); if (!good(a)) throw Error(`GET ${r.path} answers ${a.status || 'nothing'}`); return a.json; },
        prepare: async a => {
          const values: Record<string, unknown> = {}, r = await scenario(given(a), {values});
          if (r.result !== 'met') throw Error(r.reason ?? 'the data could not be prepared');
          return values;
        },
      });
    for (const v of verdicts) {
      const probe = {surface: 'api' as const, location: v.location.slice(0, 200), deviceProfile: v.profile.slice(0, 100), defectClass: v.defectClass};
      if (v.status === 'passed') pass(probe);
      else if (v.status === 'failed') fail(probe, v.severity, v.signature!, v.title!);
      else block(probe, v.title!);
    }
    const open = verdicts.find(v => v.status === 'blocked'), failed = verdicts.some(v => v.status === 'failed');
    const result = await end(report, suite.replace('-', ' ').replace(/^./, c => c.toUpperCase()), failed ? undefined : !verdicts.length ? 'Nothing could be judged' : open ? open.title!.slice(0, 300) : undefined);
    for (const shot of browser.shots.slice(0, 40)) result.evidence.push(await evidence(shot));
    return result;
  } finally {
    await browser.close();
  }
}

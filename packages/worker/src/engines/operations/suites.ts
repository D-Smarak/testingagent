import crypto from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {isDeepStrictEqual} from 'node:util';
import {fillTemplate, jsonPath, type ApiOperations} from '../../../../contracts/src/index.ts';
import type {matchingMail} from '../../shared/mailpit.ts';
import {redactText} from '../../shared/redact.ts';
import {tryRequest, type ApiAssertion, type apiSetup} from '../api/common.ts';

export type OperationsContext = Pick<ReturnType<typeof apiSetup>, 'client' | 'assertions' | 'pass' | 'fail' | 'block'> & {
  operations: ApiOperations; report: Record<string, unknown>; signal?: AbortSignal;
  /** Sessions of the declared roles, new each time. */
  signIn: () => Promise<Record<string, string>>;
  mail?: (want: {to: string; subject?: string; since: Date}) => ReturnType<typeof matchingMail>;
  /** `always`: also when the job was stopped, for putting things back. */
  control: (action: string, args?: Record<string, unknown>, always?: boolean) => Promise<any>;
};
type Severity = ApiAssertion['severity'];
const at = (location: string, defectClass: string, deviceProfile = 'any'): ApiAssertion['probe'] => ({surface: 'infra', location: location.slice(0, 300), deviceProfile, defectClass});
const good = (status: number) => status >= 200 && status < 300;
const message = (e: unknown) => redactText(String((e as Error).message)).slice(0, 200);

/** Installs, upgrades and rolls back, and tries settings that cannot work. */
export async function installationSuite(c: OperationsContext) {
  const cfg = c.operations.installation!, steps: Record<string, unknown>[] = [];
  c.report.steps = steps;
  /** One step of the operator. `undefined`: the control itself failed, which says nothing about the app. */
  const deploy = async (step: string, more: Record<string, unknown> = {}) => {
    const began = Date.now();
    try {
      const a = await c.control('deploy', {step, ...more});
      if (typeof a?.started !== 'boolean') throw Error('the control did not say whether the app started');
      const says = redactText(String(a.says ?? '')).slice(-1500);
      steps.push({step, ...more, started: a.started, seconds: Math.round((Date.now() - began) / 100) / 10, ...(says ? {says} : {}), ...(a.checks ? {checks: a.checks} : {}), ...(a.version ? {version: a.version} : {})});
      return {started: a.started as boolean, raw: String(a.says ?? ''), says, checks: (a.checks ?? {}) as Record<string, unknown>};
    } catch (e) {
      if (c.signal?.aborted) throw e;
      steps.push({step, ...more, problem: message(e)});
      return {problem: message(e)};
    }
  };
  type Step = Awaited<ReturnType<typeof deploy>>;
  const state = () => c.control('deploy-state') as Promise<Record<string, unknown>>;
  /** The step's own verdict; true when the app serves now. */
  const serves = (step: string, a: Step, defectClass: string, severity: Severity = 'P0') => {
    if ('problem' in a) { c.block(at(step, defectClass), `${step}: ${a.problem}`); return false; }
    if (a.started) c.pass(at(step, defectClass));
    else c.fail(at(step, defectClass), severity, 'does not start', `After the ${step} the app does not start: ${lastLine(a.says!)}`);
    return a.started;
  };
  const works = async (step: string, a: Step, reads: {path: string; role?: string}[], defectClass: string) => {
    for (const [name, value] of Object.entries(('checks' in a && a.checks) || {}))
      if (value === true) c.pass(at(name, defectClass)); else c.fail(at(name, defectClass), 'P1', name, `After the ${step} this is not true: ${name} (${redactText(String(value)).slice(0, 120)})`);
    const sessions = reads.some(r => r.role) ? await c.signIn() : {};
    for (const r of reads) {
      const name = 'GET ' + r.path, probe = at(name, defectClass, r.role ?? 'any'), token = r.role ? sessions[r.role] : undefined;
      if (r.role && !token) { c.fail(probe, 'P0', 'sign-in', `${r.role} cannot sign in after the ${step}`); continue; }
      const {status} = await tryRequest(c.client, 'GET', r.path, {token, identity: r.role ?? 'anon', timeoutMs: 30_000});
      if (good(status)) c.pass(probe); else c.fail(probe, 'P0', String(status), `${name} answers ${status || 'nothing'} after the ${step}`);
    }
  };
  /** Every part of before is still the same. New parts are what a new version brings. */
  const kept = (step: string, before: Record<string, unknown>, after: Record<string, unknown>, classOf: (part: string) => string, changes: Record<string, string> = {}) => {
    let compared = 0;
    const changed: unknown[] = steps.at(-1)!.changed = [] as unknown[];
    for (const [part, value] of Object.entries(before)) {
      const same = isDeepStrictEqual(value, after[part]), setting = /^setting (.+)$/.exec(part)?.[1], probe = at(step, classOf(part), part);
      if (!same) changed.push({part, before: short(value), after: short(after[part]), ...(changes[part] ? {meant: changes[part]} : {})});
      if (same || Object.hasOwn(changes, part)) { compared++; c.pass(probe); }
      else c.fail(probe, setting ? 'P1' : 'P0', setting ?? part, `The ${step} changes ${part}: ${short(value)} before, ${short(after[part])} after`);
    }
    if (!compared && !Object.keys(before).length) c.block(at(step, classOf('')), `Nothing to compare before and after the ${step}`);
  };
  const loses = (part: string) => part.startsWith('setting ') ? 'upgrade-loses-settings' : 'upgrade-loses-data';

  try {
    const first = await deploy('install');
    if (serves('install', first, 'install-failed')) {
      await works('install', first, cfg.fresh, 'broken-after-install');
      if (cfg.again) {
        const before = await state(), second = await deploy('again');
        if (serves('again', second, 'install-not-repeatable', 'P1')) kept('again', before, await state(), () => 'install-not-repeatable');
      }
    }
    if (cfg.upgrade) {
      const old = await deploy('previous');
      if ('problem' in old || !old.started) c.block(at('upgrade', 'upgrade-failed'), `The older version did not start, so there is nothing to upgrade: ${'problem' in old ? old.problem : lastLine(old.says!)}`);
      else {
        const before = await state(), up = await deploy('upgrade');
        if (serves('upgrade', up, 'upgrade-failed')) {
          kept('upgrade', before, await state(), loses, cfg.upgrade.changes);
          await works('upgrade', up, cfg.upgrade.usable, 'broken-after-upgrade');
        }
        if (cfg.upgrade.rollback && !('problem' in up)) {
          const back = await deploy('rollback');
          if (serves('rollback', back, 'rollback-failed')) {
            kept('rollback', before, await state(), () => 'rollback-loses-data');
            await works('rollback', back, cfg.upgrade.usable, 'broken-after-rollback');
          }
        }
      }
    }
    for (const s of cfg.settings) {
      const what = `${s.name} ${s.value === null ? 'missing' : s.value === '' ? 'empty' : `"${s.value}"`}`, probe = at(s.name, 'starts-with-bad-setting', what);
      const a = await deploy('setting', {name: s.name, value: s.value});
      if ('problem' in a) { c.block(probe, `${what}: ${a.problem}`); continue; }
      if (a.started) { c.fail(probe, 'P2', what, `The app starts and says that it is ready with ${what}`); continue; }
      c.pass(probe);
      const named = a.raw!.toLowerCase().includes(s.name.toLowerCase()), naming = at(s.name, 'bad-setting-not-named', what);
      if (named) c.pass(naming); else c.fail(naming, 'P3', what, `With ${what} the app does not start, and does not say which setting is wrong: ${lastLine(a.says!)}`);
    }
  } catch (e) {
    if (c.signal?.aborted) throw e;
    c.block(at('install', 'install-failed'), message(e));
  } finally {
    const back = await c.control('deploy', {step: 'end'}, true).catch(e => ({started: false, says: message(e)}));
    c.report.putBack = back?.started === true;
    if (back?.started !== true) c.block(at('end', 'install-failed'), `The normal app is not back: ${lastLine(redactText(String(back?.says ?? '')))}`);
  }
  return `Installation testing in ${steps.length} step(s)`;
}
const lastLine = (says: string) => says.trim().split('\n').at(-1)?.slice(-160) || 'it says nothing';
const short = (v: unknown) => v === undefined ? 'nothing' : redactText(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 60);

/** Things that never belong in a log, whatever the app is. The name is what a finding shows, never the text. */
const NEVER_IN_LOG: [name: string, pattern: RegExp][] = [
  ['a signed token', /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/],
  ['an authorization header', /\b(bearer|basic)\s+[\w.~+/=-]{16,}/i],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['a password in an address', /\b[a-z][a-z0-9+]{2,20}:\/\/[^\s:/@]*:(?!\*+@|\[?redacted)[^\s:/@]{3,}@/i],
];
/** The names of what a line shows and should not. */
export const secretsIn = (line: string, own: {name: string; value: string}[] = []) => [
  ...own.filter(s => forms(s.value).some(f => line.includes(f))).map(s => s.name),
  ...NEVER_IN_LOG.filter(([, p]) => p.test(line)).map(([name]) => name)];
const forms = (v: string) => [...new Set([v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v), Buffer.from(v).toString('base64').replace(/=+$/, '')])];

/** Makes declared things happen and reads what the app wrote about them. */
export async function monitoringSuite(c: OperationsContext) {
  const cfg = c.operations.monitoring!, rows: Record<string, unknown>[] = [], health: unknown[] = [];
  Object.assign(c.report, {health, events: rows});
  const lines = async (since: Date): Promise<string[]> => {
    const a = await c.control('logs', {since: since.toISOString()});
    if (!Array.isArray(a?.lines)) throw Error('the control gave no lines of the log');
    return a.lines.map(String);
  };
  for (const h of cfg.health) {
    const name = 'GET ' + h.path, probe = at(name, 'health-not-reported'), a = await tryRequest(c.client, 'GET', h.path, {timeoutMs: 15_000});
    const missing = h.names.filter(n => !a.text.toLowerCase().includes(n.toLowerCase()));
    health.push({read: name, status: a.status, missing});
    if (!good(a.status)) c.fail(probe, 'P1', String(a.status), `${name} answers ${a.status || 'nothing'} although every service runs`);
    else if (missing.length) c.fail(probe, 'P2', missing.join(', ').slice(0, 200), `${name} says nothing about ${missing.join(', ')}`);
    else c.pass(probe);
  }

  const start = new Date(), sessions = await c.signIn();
  const secrets: {name: string; value: string; probe: ApiAssertion['probe']}[] = Object.entries(sessions).filter(([, t]) => !t.startsWith('identity:'))
    .map(([role, value]) => ({name: 'session token', value, probe: at('sign-in', 'secret-in-log', role)}));
  // What needs a service down comes last, so that its end disturbs nothing.
  for (const e of [...cfg.events].sort((a, b) => Number(!!a.during) - Number(!!b.during))) {
    const {method, path, role} = e.request, location = `${method} ${path}`, row: Record<string, unknown> = {event: e.name, request: location, role};
    rows.push(row);
    const probe = (defectClass: string) => at(location, defectClass, e.name);
    const first = e.logged ? 'event-not-logged' : e.alert ? 'no-alert' : 'secret-in-log';
    let down = false;
    const fault = async (mode: string, always = false) => {
      const a = await c.control('fault', {service: e.during!.service, mode}, always);
      if (a?.mode !== mode) throw Error(`the control did not confirm ${e.during!.service} ${mode}`);
    };
    try {
      if (role && !sessions[role]) throw Error(`No session for ${role}`);
      const values = {run: crypto.randomBytes(6).toString('hex')};
      const target = fillTemplate(path, values, encodeURIComponent), body = fillTemplate(e.request.body, values), to = e.alert && fillTemplate(e.alert.to, values);
      if (e.during) { down = true; await fault(e.during.mode); }
      const since = new Date(), a = await tryRequest(c.client, method, target, {token: role && sessions[role], identity: role ?? 'anon', body, timeoutMs: 60_000});
      row.status = a.status;
      if (!e.status.includes(a.status)) throw Error(`the answer was ${a.status || 'nothing'}, not ${e.status.join(' or ')}, so it did not happen`);
      for (const field of e.secrets) {
        const value = field === 'run' ? values.run : field.startsWith('answer.') ? jsonPath(a.json, field.slice(7)) : jsonPath(body, field);
        if (typeof value !== 'string' || value.length < 6) c.block(probe('secret-in-log'), `${e.name}: ${field} has no value of 6 letters or more to look for`);
        else secrets.push({name: field, value, probe: probe('secret-in-log')});
      }
      if (e.logged) {
        const wanted = fillTemplate(e.logged, values), number = e.trace && ('header' in e.trace ? a.headers[e.trace.header.toLowerCase()] : jsonPath(a.json, e.trace.field));
        let found: string[] = [], traced: string | undefined;
        const until = Date.now() + cfg.waitSeconds * 1000;
        for (;;) {
          found = (await lines(since)).filter(l => wanted.every(w => l.includes(w)));
          traced = number ? found.find(l => l.includes(String(number))) : undefined;
          if ((e.trace && number ? traced : found.length) || Date.now() >= until) break;
          await delay(500, undefined, {signal: c.signal});
        }
        row.line = redactText(traced ?? found[0] ?? '').slice(0, 300);
        if (found.length) c.pass(probe('event-not-logged'));
        else c.fail(probe('event-not-logged'), 'P2', e.name, `${e.name}: the log says nothing about it`);
        if (e.details && found.length) {
          const details = fillTemplate(e.details, values), best = found.map(l => details.filter(d => !l.includes(d))).sort((x, y) => x.length - y.length)[0];
          if (!best.length) c.pass(probe('event-without-details'));
          else c.fail(probe('event-without-details'), 'P2', e.name, `${e.name}: the line of the log does not say ${best.join(', ')}`);
        }
        if (e.trace && found.length) {
          if (traced) c.pass(probe('event-not-traceable'));
          else c.fail(probe('event-not-traceable'), 'P3', number ? 'number not in the log' : 'no number in the answer', `${e.name}: ${number ? 'the number of the answer is not in the line of the log' : 'the answer gives no number to look for in the log'}`);
        }
      }
      if (e.alert) {
        if (!c.mail) throw Error('an alert needs a test mailbox (fixtures.mailbox)');
        const until = Date.now() + e.alert.withinSeconds * 1000;
        let told = false;
        while (!(told = (await c.mail({to: to!, subject: e.alert.subject, since})).length > 0) && Date.now() < until) await delay(1000, undefined, {signal: c.signal});
        if (told) c.pass(probe('no-alert'));
        else c.fail(probe('no-alert'), 'P2', e.name, `${e.name}: nobody is told within ${e.alert.withinSeconds} s`);
      }
    } catch (x) {
      if (c.signal?.aborted) throw x;
      row.problem = message(x);
      c.block(probe(first), `${e.name}: ${message(x)}`);
    } finally {
      if (down) await fault('off', true);
    }
  }

  // The whole time at once: a secret can also be written later, or by another service.
  await delay(Math.min(cfg.waitSeconds, 2) * 1000, undefined, {signal: c.signal});
  const all = await lines(start);
  c.report.linesRead = all.length;
  if (!all.length) c.block(at('log', 'secret-in-log'), 'The app wrote nothing at all, so there is nothing to search');
  else {
    for (const s of secrets) {
      const line = all.find(l => secretsIn(l, [s]).includes(s.name));
      if (line === undefined) c.pass(s.probe);
      else c.fail(s.probe, 'P1', s.name, `The log shows the ${s.name} of ${s.probe.deviceProfile}`);
    }
    // What was sent and found is said above; here only what nobody declared.
    const others = [...new Set(all.filter(l => !secrets.some(s => secretsIn(l, [s]).includes(s.name))).flatMap(l => secretsIn(l)))];
    if (!others.length) c.pass(at('log', 'secret-in-log'));
    for (const name of others) c.fail(at('log', 'secret-in-log', name), 'P1', name, `The log shows ${name}`);
  }
  return `Log testing of ${cfg.events.length} event(s), ${all.length} line(s) read`;
}

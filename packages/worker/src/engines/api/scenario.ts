import crypto from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {advanceSeconds, aggregate, coveringScenarios, PAGE_CLASSES, evaluateExpression, fillTemplate, judgeCheck, isDerived, jsonPath, SCENARIO_CLASSES, SCENARIO_SUITES, valuesOf, type Derived, type ApiRequestStep, type TogetherStep, type ApiScenario, type ApiScenarioStep, type PageStep, type ScenarioSuite} from '../../../../contracts/src/index.ts';
import type {EngineContext} from '../types.ts';
import {redactBody, redactJson, redactSecretValuesDeep, redactText} from '../../shared/redact.ts';
import {fixtureControl} from '../../shared/fixture-reset.ts';
import {Mailpit, matchingMail} from '../../shared/mailpit.ts';
import {root} from '../../config.ts';
import {evidence} from '../../runtime.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';
import {availableMemoryBytes} from '../../platform/memory.ts';
import {scriptTrust, startNodeSession, type NodeSession} from '../../runners/process-runner.ts';
import type {FormAnswer, FormTry, PageResult, PagesSpec, WeakAnswer, WeakTry} from '../web/pages.ts';
import {runDerived, type CaseRow} from './derived.ts';
import {apiSetup, finish, tokens, tryRequest, type ApiAssertion} from './common.ts';

type Phase = 'given' | 'when' | 'then';
type StepReport = {phase: Phase; request: string; role?: string; status: number; requestId?: string; problem?: string; answer?: string; noticed?: string[]};
export type ScenarioResult = {
  id: string; suite: ScenarioSuite; requirement: string; source: string; result: 'met' | 'broken' | 'no-verdict' | 'not-tested'; reason?: string;
  steps: StepReport[]; checks: {name: string; means: string; status: string; judged: number; detail: string; values?: unknown; example?: unknown}[];
  /** The cases a derived type worked out. */
  cases?: CaseRow[];
};
type Context = Pick<ReturnType<typeof apiSetup>, 'client' | 'assertions' | 'pass' | 'fail' | 'block'>;
/** What a scenario can use besides requests. `session` signs somebody in again when the clock has moved since. */
export type ScenarioTools = {
  control?: (action: string, args: Record<string, unknown>) => Promise<any>;
  mail?: (want: {to: string; subject?: string; has?: string; since: Date}) => Promise<unknown[]>;
  /** One step in the browser; every scenario starts without open windows. */
  page?: (step: PageStep['page'], label: string) => Promise<PageResult>;
  /** One attempt to send a form, in the same browser. */
  form?: (attempt: FormTry, label: string) => Promise<FormAnswer>;
  session?: (role: string) => Promise<string | undefined>;
  /** Whether the environment allows requests at the same moment. */
  race?: boolean;
  /** Called before the first step of each phase, also when it has no steps. */
  before?: (phase: Phase) => Promise<void>;
  /** Filled with everything the scenario keeps, for a caller that goes on with it. */
  values?: Record<string, unknown>;
  pollMs?: number;
  signal?: AbortSignal;
};
const ONLY_CHECKS: ScenarioSuite[] = ['reporting-accuracy', 'audit-trail', 'payment-reconciliation'];
/** Here a refused action says nothing about expiry, messages or background work either; only what is seen afterwards does. */
const JUDGED_IN_THEN: ScenarioSuite[] = ['time-expiry', 'notification', 'background-job'];
const pageName = (p: PageStep['page']) => `PAGE ${p.window ?? p.role ?? 'visitor'}: ${p.do.map(a => 'open' in a ? `open ${a.open}` : Object.keys(a)[0]).join(', ')}`.slice(0, 200);
const nameOf = (s: ApiScenarioStep): string => 'together' in s ? `${s.together.length * s.times} AT ONCE: ${s.together.map(nameOf).join(', ')}`.slice(0, 200) : 'page' in s ? pageName(s.page) : 'path' in s ? `${s.method} ${s.path}` : 'mail' in s ? `MAIL ${s.mail.to}${s.mail.subject ? ` "${s.mail.subject}"` : ''}` : 'advance' in s ? `ADVANCE ${advanceSeconds(s.advance)} s` : `CONTROL ${s.control}`;
/** Every step of a scenario, also those inside `derive`. */
const stepsOf = (s: ApiScenario): ApiScenarioStep[] => {
  const inside = (v: unknown): ApiScenarioStep[] => !v || typeof v !== 'object' ? [] : Array.isArray(v) ? v.flatMap(inside)
    : 'method' in v && 'path' in v && 'expect' in v || 'page' in v || 'mail' in v || 'advance' in v || 'control' in v ? [v as ApiScenarioStep] : Object.values(v).flatMap(inside);
  return inside([s.given, s.when, s.then, s.derive]);
};
const formOf = (s: ApiScenario) => s.suite === 'form-validation' && !s.untested ? s.derive as Derived['form-validation'] : undefined;
const strangerOf = (s: ApiScenario) => s.suite === 'idempotency' && !s.untested ? (s.derive as Derived['idempotency']).stranger ?? [] : [];
export const rolesOf = (s: ApiScenario) => [...stepsOf(s).flatMap(x => 'path' in x && x.role ? [x.role] : []), ...[strangerOf(s)].flat()];
export const pageRolesOf = (s: ApiScenario) => [...stepsOf(s).flatMap(x => 'page' in x && x.page.role ? [x.page.role] : []), ...[formOf(s)?.role ?? []].flat()];
const hasPages = (s: ApiScenario) => !!formOf(s) || stepsOf(s).some(x => 'page' in x);
class NoVerdict extends Error {}
class NotMet extends Error {
  constructor(readonly check: string, message: string) { super(message); }
}

/** What is wrong with an answer, or undefined. */
export function unexpected(step: ApiRequestStep, expected: ApiRequestStep['expect'], r: {status: number; text: string; json: unknown}): {check: string; text: string} | undefined {
  const allowed = expected.status, ok = allowed ? allowed.includes(r.status) : r.status >= 200 && r.status < 300;
  const place = `${step.method} ${step.path}`;
  if (!ok) return {check: `status ${place}`, text: `${place} answered ${r.status}, expected ${allowed ? allowed.join(' or ') : 'success'}`};
  const text = expected.has?.find(t => !r.text.includes(t));
  if (text !== undefined) return {check: `text ${place}`, text: `${place} does not contain "${text}"`};
  const field = expected.fields?.find(f => jsonPath(r.json, f) === undefined);
  return field === undefined ? undefined : {check: `field ${place} ${field}`, text: `${place} has no field ${field}`};
}

export async function runScenario(s: ApiScenario, ctx: Context, sessions: Record<string, string>, tools: ScenarioTools = {}): Promise<ScenarioResult> {
  const probe: ApiAssertion['probe'] = {surface: 'api', location: s.about ?? s.id, deviceProfile: s.id, defectClass: SCENARIO_CLASSES[s.suite]};
  const out: ScenarioResult = {id: s.id, suite: s.suite, requirement: s.requirement, source: s.source, result: 'met', steps: [], checks: []};
  if (s.untested) {
    ctx.assertions.push({probe, status: 'skipped', title: `${s.id} is not tested: ${s.untested}`.slice(0, 240)});
    return {...out, result: 'not-tested', reason: s.untested};
  }
  const since = new Date();
  const values: Record<string, unknown> = Object.assign(tools.values ?? {}, {run: crypto.randomBytes(6).toString('hex')});
  const seenNotes = new Set<string>();
  const broken = (check: string, raw: string) => {
    const text = redactText(raw);
    out.result = 'broken';
    out.reason ??= text;
    ctx.fail(probe, s.severity, redactText(check).slice(0, 200), `${s.id}: ${text}`.slice(0, 300));
  };
  /** Repeats `ask` until `done` or the time is over; the last answer counts. */
  const poll = async <T>(seconds: number, ask: () => Promise<T>, done: (answer: T) => boolean): Promise<T> => {
    for (const end = Date.now() + seconds * 1000; ;) {
      const answer = await ask();
      if (done(answer) || Date.now() >= end) return answer;
      await delay(Math.min(tools.pollMs ?? 2000, Math.max(1, end - Date.now())), undefined, {signal: tools.signal});
    }
  };
  /** Mail, clock and control steps. They can only fail to answer; judging is left to the checks. */
  const special = async (raw: Exclude<ApiScenarioStep, ApiRequestStep | PageStep | TogetherStep>): Promise<unknown> => {
    try {
      if ('mail' in raw) {
        if (!tools.mail) throw Error('the environment declares no fixtures.mailbox');
        const {within, all, ...want} = fillTemplate(raw.mail, values);
        const messages = await poll(within, () => tools.mail!({...want, since}), found => !all && found.length > 0);
        return {count: messages.length, messages};
      }
      if (!tools.control) throw Error('the environment declares no fixtures.control');
      if ('control' in raw) return await tools.control(raw.control, fillTemplate(raw.args, values));
      const seconds = advanceSeconds(raw.advance), answer = await tools.control('advance', {seconds});
      if (answer?.advanced !== seconds) throw Error('the target did not confirm that the time passed');
      return answer;
    } catch (e) {
      if (tools.signal?.aborted) throw e;
      throw new NoVerdict(`${nameOf(raw)}: ${(e as Error).message}`);
    }
  };
  const keep = (raw: ApiScenarioStep, json: unknown) => {
    if ('advance' in raw) return;
    if (raw.as) values[raw.as] = json;
    for (const [name, at] of Object.entries(raw.keep ?? {})) {
      const value = jsonPath(json, at);
      if (value === undefined) throw new NoVerdict(`${nameOf(raw)} has no ${at} to keep`);
      values[name] = value;
    }
    for (const a of raw.compute ?? []) {
      try {
        values[a.name] = aggregate(a, values);
      } catch (e) {
        throw new NoVerdict(`${a.name} could not be worked out: ${(e as Error).message}`);
      }
    }
  };
  /** A step in the browser. What the pages show wrong by themselves is a finding of its own where the suite counts it. */
  const browse = async (phase: Phase, raw: PageStep) => {
    const report: StepReport = {phase, request: nameOf(raw), role: raw.page.role, status: 0};
    out.steps.push(report);
    let r: PageResult;
    try {
      if (!tools.page) throw Error('the target declares no `pages`');
      r = await tools.page(fillTemplate(raw.page, values), `${s.id}-${out.steps.length}`);
    } catch (e) {
      if (tools.signal?.aborted) throw e;
      report.problem = redactBody((e as Error).message, 300);
      throw new NoVerdict(`${nameOf(raw)}: ${(e as Error).message}`);
    }
    Object.assign(report, {status: 200, noticed: r.notes.map(n => `${n.defectClass} at ${n.at}: ${n.signature}`.slice(0, 240)),
      ...(r.problem ? {problem: redactBody(r.problem.text, 300), answer: redactBody(r.answer.text, 400)} : {})});
    for (const n of r.notes.filter(n => PAGE_CLASSES[s.suite]?.includes(n.defectClass))) {
      const key = [n.defectClass, n.at, n.signature].join('\0');
      if (seenNotes.has(key)) continue;
      seenNotes.add(key);
      ctx.fail({surface: 'api', location: n.at, deviceProfile: r.viewport, defectClass: n.defectClass}, n.severity, n.signature.slice(0, 300), n.title.slice(0, 300));
    }
    if (r.problem) {
      if (phase === 'given' || ONLY_CHECKS.includes(s.suite) || phase !== 'then' && JUDGED_IN_THEN.includes(s.suite)) throw new NoVerdict(r.problem.text);
      throw new NotMet(r.problem.check, r.problem.text);
    }
    keep(raw, r.answer);
  };
  /** Sends one request. An answer that says nothing about the target (none, or too many requests) has no verdict. */
  const request = async (phase: Phase, raw: ApiRequestStep, parallel = false) => {
    let path: string, body: unknown, headers: Record<string, string> | undefined, expected: ApiRequestStep['expect'];
    try {
      path = fillTemplate(raw.path, values, encodeURIComponent);
      body = fillTemplate(raw.body, values);
      headers = fillTemplate(raw.headers, values);
      expected = fillTemplate(raw.expect, values);
    } catch (e) {
      throw new NoVerdict(`${raw.method} ${raw.path}: ${(e as Error).message}`);
    }
    const token = raw.role ? tools.session ? await tools.session(raw.role) : sessions[raw.role] : undefined;
    if (raw.role && !token && tools.session) throw new NoVerdict(`No session for ${raw.role}`);
    const ask = () => tryRequest(ctx.client, raw.method, path, {token, identity: raw.role ?? 'anon', body, headers, parallel});
    const reached = (it: unknown) => {
      try { return evaluateExpression(raw.until!.rule, {...values, it}) === true; } catch { return false; }
    };
    const r = raw.until ? await poll(raw.until.within, ask, answer => reached(answer.json)) : await ask();
    const wrong = unexpected(raw, expected, r);
    const report: StepReport = {phase, request: `${raw.method} ${raw.path}`, role: raw.role, status: r.status, requestId: r.headers['x-request-id'],
      // Being refused is normal for one of several requests at the same moment.
      ...(wrong && !(parallel && r.status >= 400 && r.status < 500) ? {problem: redactBody(wrong.text, 300), answer: redactBody(r.text, 400)} : {})};
    out.steps.push(report);
    return {r, wrong, expected};
  };
  /** Sends requests at the same moment. No answer, or "too many requests", says nothing about the target: undefined. */
  const together = async (phase: Phase, steps: ApiRequestStep[]) => {
    if (!tools.race) throw new NoVerdict('the environment does not allow requests at the same moment (safety.allowRace)');
    // Every request takes its values before the first one is sent.
    const sent = steps.map((raw, i) => { values.nth = i + 1; return request(phase, raw, true); });
    return (await Promise.all(sent)).map(({r}) => r.status === 0 || r.status === 429 ? undefined : r);
  };
  const step = async (phase: Phase, raw: ApiScenarioStep) => {
    if ('page' in raw) return browse(phase, raw);
    if ('together' in raw) {
      const all = await together(phase, Array.from({length: raw.times}, () => raw.together).flat()), answers = all.filter(r => r !== undefined);
      if (answers.length < all.length) throw new NoVerdict(`${nameOf(raw)}: ${all.length - answers.length} of ${all.length} requests got no answer or were too many`);
      const of = (from: number, to: number) => answers.filter(r => r.status >= from && r.status < to).length, succeeded = of(200, 300), crashed = of(500, 600);
      if (phase === 'given' && !succeeded) throw new NoVerdict(`${nameOf(raw)}: none of them succeeded`);
      return keep(raw, {succeeded, crashed, refused: all.length - succeeded - crashed,
        answers: answers.map(r => ({status: r.status, ok: r.status >= 200 && r.status < 300, body: r.json}))});
    }
    if (!('path' in raw)) {
      const report: StepReport = {phase, request: nameOf(raw), status: 0};
      out.steps.push(report);
      try {
        const answer = await special(raw);
        report.status = 200;
        return keep(raw, answer);
      } catch (e) {
        if (e instanceof NoVerdict) report.problem = redactBody(e.message, 300);
        throw e;
      }
    }
    const {r, wrong, expected} = await request(phase, raw);
    // No answer and "too many requests" say nothing about the requirement. A server error does, once the scenario acts.
    // Reports and audit trails are judged by their checks only: a refused action proves nothing about its record.
    if (wrong && (phase === 'given' || ONLY_CHECKS.includes(s.suite) || phase !== 'then' && JUDGED_IN_THEN.includes(s.suite) || r.status === 0 || r.status === 429 && !expected.status?.includes(429))) throw new NoVerdict(wrong.text);
    if (wrong) throw new NotMet(wrong.check, wrong.text);
    keep(raw, r.json);
  };
  /** The derived types: their cases report findings of their own, each once. */
  const derived = async () => {
    const told = new Set<string>(), probeOf = (defectClass: string, at?: string) => ({...probe, defectClass, ...(at ? {location: at} : {})});
    const {rows, open} = await runDerived(s, {
      values, keep, prepare: raw => step('given', raw),
      send: async raw => {
        const {r} = await request('when', raw);
        if (r.status === 0 || r.status === 429 && !raw.expect.status?.includes(429)) throw new NoVerdict(`${raw.method} ${raw.path} answered ${r.status || 'nothing'}`);
        return r;
      },
      together: steps => together('when', steps),
      form: async (attempt, label) => {
        try {
          if (!tools.form) throw Error('the target declares no `pages`');
          return await tools.form(attempt, `${s.id}-${label}`);
        } catch (e) {
          if (tools.signal?.aborted) throw e;
          throw new NoVerdict((e as Error).message);
        }
      },
      fail: (defectClass, signature, text, at) => {
        out.result = 'broken';
        out.reason ??= redactText(text);
        const key = [defectClass, signature, at].join('\0');
        if (!told.has(key)) ctx.fail(probeOf(defectClass, at), s.severity, redactBody(signature, 200), redactBody(`${s.id}: ${text}`, 300));
        told.add(key);
      },
      pass: (defectClass, at) => ctx.pass(probeOf(defectClass, at)),
      noVerdict: e => e instanceof NoVerdict || (e as any)?.noVerdict === true,
    });
    out.cases = rows;
    if (open) throw new NoVerdict(open);
  };
  try {
    if (isDerived(s.suite)) {
      for (const raw of s.given) await step('given', raw);
      await derived();
    }
    for (const phase of ['given', 'when', 'then'] as const) if (!isDerived(s.suite)) {
      await tools.before?.(phase);
      for (const raw of s[phase]) await step(phase, raw);
    }
    let open = '';
    for (const c of s.checks) {
      const v = judgeCheck(c, values);
      out.checks.push({name: c.name, means: c.means, status: v.status, judged: v.judged, detail: v.detail === undefined ? v.detail : redactText(v.detail),
        values: redactSecretValuesDeep(redactJson(valuesOf(c.rule, values))), ...(v.example === undefined ? {} : {example: redactSecretValuesDeep(redactJson(v.example))})});
      if (v.status === 'failed') broken(c.name, `${c.means}: ${v.detail}`);
      if (v.status === 'blocked') open ||= `${c.name}: ${v.detail}`;
    }
    if (open) throw new NoVerdict(open);
  } catch (e) {
    if (e instanceof NotMet) broken(e.check, e.message);
    else if (e instanceof NoVerdict) {
      if (out.result === 'met') Object.assign(out, {result: 'no-verdict', reason: redactText(e.message)});
      ctx.block(probe, `${s.id}: ${redactText(e.message)}`);
    } else throw e;
  }
  // Table rules pass one by one, each for its own column.
  if (out.result === 'met' && s.suite !== 'data-integrity') ctx.pass(probe);
  return out;
}

/** The isolated browser of this job. It starts with the first `page` step and needs the web app's own environment to be local. */
export function pageBrowser(job: any, setup: ReturnType<typeof apiSetup>, roles: string[], signal?: AbortSignal) {
  const pages = setup.target.pages, shots: string[] = [];
  const web = pages && (job.project.environments ?? []).find((e: any) => e.name === pages.environment);
  let child: Promise<NodeSession> | undefined;
  const start = async (): Promise<NodeSession> => {
    if (!web) throw Error('the project has no environment for its pages');
    if (!isLoopbackKind(web.kind) || !isLoopbackKind(job.environment?.kind)) throw Error('page steps run in local environments only');
    if (availableMemoryBytes() < 900 * 2 ** 20) throw Error('not enough free memory for a browser');
    const signIn: PagesSpec['signIn'] = {};
    for (const role of roles) {
      const script = pages.signIn[role] && path.resolve(root, pages.signIn[role]);
      if (script && scriptTrust(script) !== 'trusted') throw Error('Sign-in scripts must live in reviewed TestingAgent paths');
      if (script) signIn[role] = script;
    }
    const {found} = await resolveAccounts(job, roles);
    const spec: PagesSpec = {jobId: job.id, origin: web.origin, basePath: pages.basePath ?? '/', firstPartyOrigins: pages.firstPartyOrigins ?? [], ignoreHTTPSErrors: web.tls?.allowSelfSigned === true, signIn};
    return startNodeSession(fileURLToPath(new URL('../web/pages-child.ts', import.meta.url)), [], {jobDir: setup.dir, signal, nodeArgs: ['--import', 'tsx'], stdinInit: JSON.stringify({spec, credentials: found})});
  };
  return {
    shots,
    page: async (step: PageStep['page'], label: string): Promise<PageResult> => {
      const session = await (child ??= start());
      const r: PageResult = await session.request('step', {step, shot: path.join(setup.dir, `${label.replace(/[^A-Za-z0-9-]+/g, '-')}.png`)}, 240_000);
      if (r.screenshot) shots.push(r.screenshot);
      return r;
    },
    form: async (attempt: FormTry, label: string): Promise<FormAnswer> => {
      const session = await (child ??= start());
      const r: FormAnswer = await session.request('form', {attempt, shot: path.join(setup.dir, `${label.replace(/[^A-Za-z0-9-]+/g, '-').slice(0, 80)}.png`)}, 240_000);
      if (r.screenshot) shots.push(r.screenshot);
      return r;
    },
    weak: async (attempt: WeakTry, label: string): Promise<WeakAnswer> => {
      const session = await (child ??= start());
      const r: WeakAnswer = await session.request('weak', {attempt, shot: path.join(setup.dir, `${label.replace(/[^A-Za-z0-9-]+/g, '-').slice(0, 80)}.png`)}, 240_000);
      if (r.screenshot) shots.push(r.screenshot);
      return r;
    },
    clear: async () => { if (child) await (await child).request('clear', {}, 30_000); },
    close: async () => { if (child) await child.then(c => c.close(), () => {}); },
  };
}

/** Runs the declared scenarios of one suite (`input.suite`), one after the other, and writes the requirement table. */
export async function apiScenario(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const suite = job.input?.suite as ScenarioSuite;
  if (!SCENARIO_SUITES.includes(suite)) throw Error('api-scenario needs input.suite: ' + SCENARIO_SUITES.join(', '));
  const setup = apiSetup(job, signal, ctx);
  const only: unknown = job.input?.only, changed: unknown = job.input?.changed;
  let scenarios = ((setup.target.scenarios ?? []) as ApiScenario[]).filter(s => s.suite === suite && (!Array.isArray(only) || only.includes(s.id)));
  const declared = scenarios.length;
  if (Array.isArray(changed)) scenarios = coveringScenarios(scenarios, changed.map(String));
  const roles = [...new Set(scenarios.flatMap(rolesOf))];
  const {tokens: sessions, missing} = await tokens(job, setup.client, roles);
  const rows: ScenarioResult[] = [], stale = new Set<string>(), fixtures = job.environment?.config?.fixtures;
  const box = fixtures?.mailbox ? new Mailpit(fixtures.mailbox.mailpit) : undefined;
  const browser = pageBrowser(job, setup, [...new Set(scenarios.flatMap(pageRolesOf))], signal);
  const tools: ScenarioTools = {
    signal,
    race: job.environment?.safety?.allowRace === true,
    page: setup.target.pages && browser.page,
    form: setup.target.pages && browser.form,
    mail: box && (want => matchingMail(box, want)),
    control: fixtures?.control && (async (action, args) => {
      // Sessions age with everything else, so nobody keeps an old one after the clock moved.
      if (action === 'advance') for (const role of roles) stale.add(role);
      return fixtureControl(job, action, args, signal);
    }),
    session: async role => {
      if (stale.delete(role)) {
        const again = await tokens(job, setup.client, [role]);
        if (again.tokens[role]) sessions[role] = again.tokens[role];
        else delete sessions[role];
      }
      return sessions[role];
    },
  };
  try {
    for (const s of scenarios) {
      const absent = rolesOf(s).find(role => !sessions[role]);
      if (absent) {
        setup.block({surface: 'api', location: s.about ?? s.id, deviceProfile: s.id, defectClass: SCENARIO_CLASSES[suite]}, `${s.id}: no session for ${absent}`);
        rows.push({id: s.id, suite, requirement: s.requirement, source: s.source, result: 'no-verdict', reason: `No session for ${absent}`, steps: [], checks: []});
      } else rows.push(await runScenario(s, setup, sessions, tools));
      if (hasPages(s)) await browser.clear().catch(() => {});
    }
  } finally {
    await browser.close();
  }
  const count = (result: ScenarioResult['result']) => rows.filter(r => r.result === result).length;
  const tested = rows.length - count('not-tested'), open = count('no-verdict');
  const result = await finish(setup.dir, 'requirements-report.json', {suite, target: setup.target.id, requirements: rows}, setup.client, setup.assertions,
    `Requirements: ${count('met')} met, ${count('broken')} broken, ${open} without a verdict, ${count('not-tested')} not tested`, {target: setup.target.id, missingAccounts: missing},
    !tested ? declared && Array.isArray(changed) ? 'No check of this type covers the changed files' : 'No scenario of this type is declared for this target' : open && !count('broken') ? `${open} requirement(s) without a verdict: ${rows.find(r => r.result === 'no-verdict')!.reason}`.slice(0, 300) : undefined);
  for (const shot of browser.shots.slice(0, 60)) result.evidence.push(await evidence(shot));
  return result;
}

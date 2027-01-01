import {z} from 'zod';
import {DERIVED, DERIVED_CLASSES, isDerived} from './derived-tests.ts';
import {evaluateExpression, jsonPath} from './oracle-expr.ts';
import {checkSchema, requestsIn, stepSchema, type Aggregate, type ApiScenarioCheck, type ApiScenarioStep} from './scenario-steps.ts';

/**
 * Written requirements as runnable scenarios: `given` prepares, `when` acts, `then` looks, `checks` judge. One engine
 * (api-scenario) runs them; the test type decides what a scenario must contain and what its failure is called.
 */
export const SCENARIO_CLASSES = {
  product: 'feature-missing',
  'user-acceptance': 'acceptance-failed',
  'business-rule': 'rule-broken',
  'reporting-accuracy': 'report-figure-wrong',
  'audit-trail': 'action-not-recorded',
  'payment-reconciliation': 'balance-mismatch',
  'time-expiry': 'expired-still-valid',
  notification: 'message-not-sent',
  sanity: 'changed-area-broken',
  'ui-functional': 'control-broken',
  'end-to-end': 'journey-broken',
  system: 'requirement-not-met',
  regression: 'fixed-bug-returned',
  'multi-user': 'stale-for-other-user',
  negative: 'raw-error-shown',
  'boundary-value': 'boundary-accepted',
  pairwise: 'combination-wrong',
  'state-transition': 'forbidden-transition',
  'form-validation': 'invalid-input-accepted',
  'data-integrity': 'orphan-row',
  'api-integration': 'chain-broken',
  webhook: 'webhook-signature-ignored',
  idempotency: 'duplicate-on-retry',
  concurrency: 'race-double-submit',
  'background-job': 'job-had-no-effect',
} as const;
export type ScenarioSuite = keyof typeof SCENARIO_CLASSES;
export const SCENARIO_SUITES = Object.keys(SCENARIO_CLASSES) as [ScenarioSuite, ...ScenarioSuite[]];

/** What a browser step notices by itself on the pages it visits. Each class counts for one suite; the others only list it in the report. */
export const PAGE_CLASSES: Partial<Record<ScenarioSuite, string[]>> = {
  'ui-functional': ['page-error', 'console-error', 'error-boundary', 'technical-error-shown', 'false-success-message'],
};
/** Every class of findings a suite can report. */
export const suiteClasses = (suite: ScenarioSuite): string[] =>
  [SCENARIO_CLASSES[suite], ...PAGE_CLASSES[suite] ?? [], ...isDerived(suite) ? DERIVED_CLASSES[suite] : []];

/** A request that needs what an earlier step of the chain answered. */
function usesKeptValue(steps: ApiScenarioStep[]): boolean {
  const kept = new Set<string>();
  return steps.some(x => {
    const uses = requestsIn(x).some(r => [...JSON.stringify([r.path, r.body, r.headers]).matchAll(/\{\{(\w+)(?:\.\w+)*\}\}/g)].some(m => kept.has(m[1])));
    if ('keep' in x) Object.keys(x.keep ?? {}).forEach(k => kept.add(k));
    if ('compute' in x) x.compute?.forEach(c => kept.add(c.name));
    return uses;
  });
}

export const apiScenarioSchema = z.strictObject({
  /** Requirement id as the documents write it. */
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/),
  suite: z.enum(SCENARIO_SUITES),
  requirement: z.string().min(5).max(600),
  /** Where the requirement is written: file and line or section. */
  source: z.string().min(3).max(200),
  severity: z.enum(['P0', 'P1', 'P2', 'P3']).default('P2'),
  /** Place shown on the finding, for example the operation of a report. Default: the id. */
  about: z.string().min(1).max(200).optional(),
  /** Files of the target this check covers, with `*` for any text: a sanity run for a change takes only the scenarios it touches. */
  covers: z.array(z.string().min(2).max(200)).min(1).max(30).optional(),
  given: z.array(stepSchema).max(20).default([]),
  when: z.array(stepSchema).max(20).default([]),
  then: z.array(stepSchema).max(20).default([]),
  checks: z.array(checkSchema).max(30).default([]),
  /** What the cases are worked out from, for the types in derived-tests.ts; each type has its own form. */
  derive: z.unknown().optional(),
  /** Why no test can decide this requirement yet. It is listed as not tested, never as met. */
  untested: z.string().min(5).max(400).optional(),
}).superRefine((s, ctx) => {
  const need = (ok: boolean, message: string) => { if (!ok) ctx.addIssue({code: 'custom', message: `${s.id}: ${message}`}); };
  if (s.untested) return need(!s.given.length && !s.when.length && !s.then.length && !s.checks.length && s.derive === undefined, 'an untested requirement has no steps');
  if (isDerived(s.suite)) {
    need(!!s.about, 'name the operation, page or thing in `about`');
    return need(!s.when.length && !s.then.length && !s.checks.length, 'the cases come from `derive`; only `given` can prepare');
  }
  need(s.derive === undefined, `${s.suite} has no \`derive\``);
  need(s.given.length + s.when.length + s.then.length > 0, 'at least one step is needed');
  need(new Set(s.checks.map(c => c.name)).size === s.checks.length, 'check names must be unique');
  if (s.suite === 'product') need(s.then.length > 0, 'a product scenario looks for the feature in `then`');
  if (s.suite === 'user-acceptance') need(s.when.length > 0 && s.then.length + s.checks.length > 0, 'an acceptance scenario acts in `when` and looks in `then` or `checks`');
  if (s.suite === 'business-rule') need(s.checks.length > 0, 'a business rule needs a check');
  if (s.suite === 'reporting-accuracy') need(!!s.about && s.checks.length > 0 && [...s.given, ...s.when, ...s.then].some(x => 'compute' in x && x.compute), 'a report scenario names the report in `about`, works its figures out with `compute` and compares them in `checks`');
  if (s.suite === 'audit-trail') need(!!s.about && s.when.length > 0 && s.checks.length > 0, 'an audit scenario names the action in `about`, does it in `when` and looks for its entry in `checks`');
  const steps = [...s.given, ...s.when, ...s.then];
  need(s.checks.length > 0 || !steps.some(x => 'together' in x), 'requests sent together are judged by `checks`');
  if (s.suite === 'payment-reconciliation') need(!!s.about && s.checks.length > 0, 'a reconciliation scenario names the balance in `about` and compares both sides in `checks`');
  if (s.suite === 'time-expiry') need(!!s.about && s.checks.length > 0 && steps.some(x => 'advance' in x), 'an expiry scenario names what expires in `about`, lets time pass with `advance` and judges in `checks`');
  if (s.suite === 'notification') need(!!s.about && s.when.length > 0 && s.checks.length > 0 && steps.some(x => 'mail' in x), 'a notification scenario names the message in `about`, causes it in `when`, reads the mailbox with `mail` and judges in `checks`');
  const pages = steps.flatMap(x => 'page' in x ? [x.page] : []), judged = s.checks.length > 0 || pages.some(p => p.do.some(a => 'see' in a || 'notSee' in a || 'at' in a));
  if (s.suite === 'sanity') need(!!s.about && !!s.covers && judged, 'a sanity scenario names the area in `about`, its files in `covers`, and looks at the result');
  if (s.suite === 'ui-functional') need(!!s.about && pages.some(p => p.do.some(a => !('see' in a || 'notSee' in a || 'at' in a || 'read' in a))) && judged, 'a UI scenario names the page in `about`, uses it with a `page` step and looks at the result');
  if (s.suite === 'end-to-end') need(!!s.about && s.when.some(x => 'page' in x) && pages.reduce((n, p) => n + p.do.length, 0) >= 4 && judged, 'a journey names itself in `about`, goes through the pages in `when` (4 actions or more) and looks at the result');
  if (s.suite === 'system') need(!!s.about && s.checks.length > 0 && new Set(steps.map(x => 'page' in x ? 'page' : 'mail' in x ? 'mail' : requestsIn(x).length ? 'api' : 'control')).size > 1, 'a system scenario names the requirement in `about` and compares at least two parts of the system (pages, API, mail, background work) in `checks`');
  if (s.suite === 'api-integration') need(!!s.about && steps.flatMap(requestsIn).length > 1 && usesKeptValue(steps), 'an API integration scenario names the operation or chain in `about` and has at least two requests, a later one using a value an earlier one kept');
  if (s.suite === 'background-job') need(!!s.about && s.checks.length > 0 && steps.some(x => 'advance' in x || 'control' in x || 'mail' in x || 'path' in x && !!x.until), 'a background job scenario names the job in `about`, lets it run (`advance`, a `control` action, `until` or `mail`) and judges its effect in `checks`');
  if (s.suite === 'regression') need(!!s.about && s.checks.length > 0, 'a regression scenario names the fixed bug in `about` and proves in `checks` that it stays fixed');
  if (s.suite === 'multi-user') need(!!s.about && new Set(steps.flatMap(x => 'page' in x ? [x.page.role ?? x.page.window ?? 'visitor'] : requestsIn(x).flatMap(r => r.role ? [r.role] : []))).size > 1 && s.checks.length > 0, 'a multi-user scenario names the shared thing in `about`, has at least two people and judges in `checks`');
}).transform((s, ctx) => {
  if (!isDerived(s.suite) || s.untested) return s;
  const derive = DERIVED[s.suite].safeParse(s.derive);
  if (derive.success) return {...s, derive: derive.data as unknown};
  for (const i of derive.error.issues) ctx.addIssue({code: 'custom', message: `${s.id}: ${i.message}`, path: ['derive', ...i.path]});
  return z.NEVER;
});
export type ApiScenario = z.infer<typeof apiScenarioSchema>;
export const apiScenariosSchema = z.array(apiScenarioSchema).max(300)
  .refine(list => new Set(list.map(s => `${s.suite} ${s.id}`)).size === list.length, 'A scenario id may occur once per suite');

const wildcard = (pattern: string) => new RegExp('^' + pattern.split('*').map(p => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
/** The scenarios a change touches. */
export const coveringScenarios = <T extends {covers?: string[]}>(scenarios: T[], changed: string[]): T[] =>
  scenarios.filter(s => s.covers?.some(c => changed.some(f => wildcard(c).test(f))));

type Values = Record<string, unknown>;
/** A kept value, or a field inside one: {{order}}, {{books.table}}, {{list.0.id}}. */
const PLACEHOLDER = /\{\{(\w+(?:\.\w+)*)\}\}/g;
const ONLY_PLACEHOLDER = new RegExp(`^${PLACEHOLDER.source}$`);
/** A string that is only one placeholder keeps the type of the value. A missing value is an error, never an empty text. */
export function fillTemplate<T>(value: T, values: Values, encode = (s: string) => s): T {
  const get = (name: string) => {
    const root = name.split('.')[0], found = Object.hasOwn(values, root) ? root === name ? values[name] : jsonPath(values, name) : undefined;
    if (found === undefined || found === null || typeof found === 'function') throw Error(`No value for {{${name}}}`);
    return found;
  };
  if (typeof value === 'string') {
    const whole = ONLY_PLACEHOLDER.exec(value);
    return (whole ? get(whole[1]) : value.replace(PLACEHOLDER, (_, name) => encode(String(get(name))))) as T;
  }
  if (Array.isArray(value)) return value.map(v => fillTemplate(v, values, encode)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillTemplate(v, values, encode)])) as T;
  return value;
}

const listAt = (values: Values, path: string): unknown[] => {
  const list = jsonPath(values, path);
  if (!Array.isArray(list)) throw Error(`${path} is not a list`);
  return list;
};
const matching = (list: unknown[], values: Values, where?: string) => where ? list.filter(it => evaluateExpression(where, {...values, it}) === true) : list;

export function aggregate(a: Omit<Aggregate, 'name'>, values: Values): unknown {
  const records = matching(listAt(values, a.from), values, a.where);
  if (a.op === 'count') return records.length;
  if (a.op === 'first' || a.op === 'last') {
    const record = records.at(a.op === 'first' ? 0 : -1);
    return a.field && records.length ? jsonPath(record, a.field) : record;
  }
  const figures = records.map(r => {
    const raw = jsonPath(r, a.field!), n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
    if (typeof n !== 'number' || !Number.isFinite(n)) throw Error(`${a.from}: ${a.field} is not a number in every record`);
    return n;
  });
  if (a.op === 'sum') return figures.reduce((t, n) => t + n, 0);
  return figures.length ? Math[a.op](...figures) : undefined;
}

export type CheckVerdict = {status: 'passed' | 'failed' | 'blocked'; judged: number; broken: number; detail: string; example?: unknown};
/** `failed` only when the rule could be worked out and was false. What cannot be worked out has no verdict. */
export function judgeCheck(check: ApiScenarioCheck, values: Values): CheckVerdict {
  try {
    const records = check.each ? matching(listAt(values, check.each), values, check.where) : [undefined];
    if (!records.length) return {status: 'blocked', judged: 0, broken: 0, detail: `${check.each} has no matching record to judge`};
    const broken = records.filter(it => {
      const answer = evaluateExpression(check.rule, check.each ? {...values, it} : values);
      if (typeof answer !== 'boolean') throw Error('The rule does not answer yes or no');
      return !answer;
    });
    return {status: broken.length ? 'failed' : 'passed', judged: records.length, broken: broken.length,
      detail: broken.length ? (check.each ? `${broken.length} of ${records.length} records break it` : 'not true') : 'true', example: check.each ? broken[0] : undefined};
  } catch (e) {
    return {status: 'blocked', judged: 0, broken: 0, detail: `Could not be worked out: ${(e as Error).message}`.slice(0, 200)};
  }
}

/** The values a rule reads, for the report. */
export function valuesOf(rule: string, values: Values): Values {
  const names = rule.replace(/"[^"]*"|'[^']*'/g, ' ').match(/[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*(?!\s*\()/g) ?? [];
  return Object.fromEntries([...new Set(names)].filter(n => !['true', 'false', 'null'].includes(n)).flatMap(n => {
    const v = jsonPath(values, n);
    return v === undefined || (v && typeof v === 'object') ? [] : [[n, v]];
  }));
}

import {z} from 'zod';
import {jsonPath, evaluateExpression} from './oracle-expr.ts';
import {actionSchema, checkSchema, expression, locatorSchema, requestStepSchema, stepSchema, variable, type ApiRequestStep} from './scenario-steps.ts';

/**
 * Test types that work their cases out themselves. A scenario declares what is allowed (limits, options, states, a form, table
 * rules) in `derive`; the engine makes the cases, tries each one, and judges it. `given` prepares once, `before` before every case.
 * `{{case}}` is a value of its own for every case.
 */
const before = z.array(stepSchema).max(12).default([]);
const label = z.string().min(1).max(80);
const list = z.string().min(1).max(200);
/** A figure that a refused request must leave as it was. */
const unchanged = z.array(z.strictObject({look: requestStepSchema, value: z.string().min(1).max(200)})).max(5).default([]);

const negativeSchema = z.strictObject({
  before,
  /** Wrong requests. Each must be refused with a 4xx (or `expect.status`) and a readable reason, without technical text. */
  wrong: z.array(z.strictObject({name: label, before, request: requestStepSchema})).min(1).max(60),
  unchanged,
});
const boundarySchema = z.strictObject({
  before,
  /** The request with `{{value}}` in the place of the field. */
  request: requestStepSchema,
  field: label,
  /** The limits as the requirement states them, both allowed. The cases are the limits and their neighbours. */
  min: z.number().optional(),
  max: z.number().optional(),
  /** Distance to the neighbours. */
  step: z.number().positive().default(1),
  /** `length` tries texts of that many characters. */
  of: z.enum(['number', 'length']).default('number'),
  /** Characters for `length`. */
  characters: z.string().min(1).max(100).default('abcdefghijklmnopqrstuvwxyz'),
  /** One value for each further class of values that is handled alike. */
  accepted: z.array(z.unknown()).max(20).default([]),
  refused: z.array(z.unknown()).max(20).default([]),
  /** Judged after every accepted value: `value` is the value, `answer` the JSON answer. */
  checks: z.array(checkSchema).max(5).default([]),
  unchanged,
}).refine(b => b.min !== undefined || b.max !== undefined, 'a boundary needs `min` or `max`')
  .refine(b => (b.min ?? -Infinity) <= (b.max ?? Infinity), '`min` is above `max`')
  .refine(b => b.of !== 'length' || (b.max ?? 0) <= 20_000 && (b.min ?? 0) >= 0 && Number.isInteger(b.step), 'a length is a whole number up to 20000');
const pairwiseSchema = z.strictObject({
  before,
  /** Options and their values; `null` leaves the option out of the address or body. A list, because the database does not keep the order of keys. */
  factors: z.array(z.strictObject({name: variable, values: z.array(z.union([z.string().max(200), z.number(), z.boolean(), z.null()])).min(2).max(12)})).min(3).max(12),
  request: requestStepSchema,
  /** Combinations that are not allowed (true when allowed) must be refused. */
  allowed: expression.optional(),
  /** Judged for every allowed combination; the options, `answer` and the figures of the request can be used. */
  checks: z.array(checkSchema).min(1).max(10),
}).refine(p => new Set(p.factors.map(f => f.name)).size === p.factors.length, 'option names must be unique');
const stateSchema = z.strictObject({
  /** Makes a new thing for every case, in the first state of the list. */
  create: z.array(stepSchema).min(1).max(20),
  /** Reads the thing (the answer is `it`); the state is the one whose rule holds. */
  look: requestStepSchema,
  states: z.array(z.strictObject({name: label, is: expression})).min(2).max(12),
  /** `from` lists where the event is allowed; an empty list means nowhere. */
  events: z.array(z.strictObject({name: label, before, request: requestStepSchema, from: z.array(label).max(12), to: label})).min(1).max(15),
}).superRefine((m, ctx) => {
  const names = m.states.map(s => s.name), refuse = (message: string) => ctx.addIssue({code: 'custom', message});
  if (new Set(names).size !== names.length || new Set(m.events.map(e => e.name)).size !== m.events.length) refuse('names of states and events must be unique');
  for (const e of m.events) for (const s of [...e.from, e.to]) if (!names.includes(s)) refuse(`event ${e.name} names the unknown state ${s}`);
  // A state that only forbidden events lead to must never happen, so nothing starts from it.
  for (const s of names.slice(1)) if (!m.events.some(e => e.to === s)) refuse(`no event leads to the state ${s}`);
});
const fieldSchema = z.strictObject({
  /** The name of the finding: the label a person sees. */
  name: label,
  at: locatorSchema,
  as: z.enum(['text', 'choose', 'tick']).default('text'),
  /** `{{case}}` makes it new every time. */
  valid: z.string().max(5000),
  /** An empty field must be refused too. */
  required: z.boolean().default(false),
  /** Values that must be refused. */
  wrong: z.array(z.string().max(5000)).max(15).default([]),
}).refine(f => f.as === 'text' || !f.wrong.length, '`wrong` values are for text fields');
export type FormField = z.infer<typeof fieldSchema>;
const formSchema = z.strictObject({
  role: z.string().min(1).max(40).optional(),
  viewport: z.enum(['web-desktop', 'web-mobile']).default('web-desktop'),
  /** Opens the empty form, before every case. */
  open: z.array(actionSchema).min(1).max(15),
  fields: z.array(fieldSchema).min(1).max(20),
  submit: locatorSchema,
  /** What only an accepted form leads to; one of them is enough. */
  accepted: z.strictObject({
    see: z.string().min(1).max(300).optional(),
    at: z.string().startsWith('/').max(300).optional(),
    call: z.strictObject({method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']), path: z.string().startsWith('/').max(300)}).optional(),
  }).refine(a => a.see || a.at || a.call, '`accepted` needs see, at or call'),
}).refine(f => f.fields.some(x => x.required || x.wrong.length), 'at least one field needs `required` or `wrong`');
const place = {at: z.string().regex(/^[A-Za-z0-9_.]{3,120}$/), rows: list, where: expression.optional()};
const integritySchema = z.strictObject({
  rules: z.array(z.discriminatedUnion('kind', [
    /** Every value of `field` exists among the records (or values) of `in`. An empty value refers to nothing. */
    z.strictObject({kind: z.literal('reference'), ...place, field: list, in: list, key: list.optional()}),
    /** No two rows have the same values in `fields`; rows with an empty one do not count. */
    z.strictObject({kind: z.literal('unique'), ...place, fields: z.array(list).min(1).max(5)}),
    /** Holds for every row (the row is `it`). */
    z.strictObject({kind: z.literal('row'), ...place, means: z.string().min(3).max(300), rule: expression}),
    /** The figure in the row equals the sum (or number) of the rows of `of` that point to it. */
    z.strictObject({kind: z.literal('total'), ...place, field: list, key: list.default('id'), of: list, link: list, sum: list.optional(), ofWhere: expression.optional()}),
  ])).min(1).max(60),
});
/** Whether a message had its effect: `look` reads the thing (the answer is `it`). */
const effect = {look: requestStepSchema, waiting: expression, done: expression};
const webhookSchema = z.strictObject({
  /** Makes a new thing for every case and the genuine message for it, for example with a `control` action that signs it. */
  create: z.array(stepSchema).min(1).max(20),
  /** Delivers the genuine message; its signature is in the header `signature`. */
  deliver: requestStepSchema,
  signature: z.string().regex(/^[A-Za-z0-9-]+$/),
  /** Values put into the body after signing: the signature is then right for another message. */
  altered: z.record(z.string().min(1).max(80), z.unknown()).refine(a => Object.keys(a).length > 0, 'Change at least one value'),
  ...effect,
  /** Figures that a second delivery of the same message must leave as they are. */
  once: unchanged.refine(u => u.length > 0, 'name a figure that a repeated message must not change'),
  /** Further genuine messages: `before` prepares (time passes, another message is signed), `then` says what they may do. */
  more: z.array(z.strictObject({name: label, before, then: z.enum(['done', 'waiting'])})).max(10).default([]),
}).refine(w => Object.keys(w.deliver.headers ?? {}).some(h => h.toLowerCase() === w.signature.toLowerCase()), '`deliver` has no header with the name in `signature`');
const idempotencySchema = z.strictObject({
  before,
  /** The request with its key, `{{key}}`, in a header or the body. The key is new in every case. */
  request: requestStepSchema,
  /** Values that name the thing the request made; a repeated request must answer with the same ones. */
  same: z.array(z.string().min(1).max(200)).min(1).max(10),
  /** Figures that the repeated request must leave as the first one left them. */
  once: unchanged.refine(u => u.length > 0, 'name a figure that a repeated request must not change'),
  /** Another request with the same key. It must be refused; the first answer would make the sender believe it was done. */
  other: requestStepSchema.optional(),
  /** Another person who sends the same request with the same key and must not get the first person's answer. */
  stranger: z.string().min(1).max(40).optional(),
}).refine(i => /\{\{key\}\}/.test(JSON.stringify([i.request.headers, i.request.body, i.request.path])), 'the request does not use {{key}}');
const concurrencySchema = z.strictObject({
  before,
  /** Sent at the same moment, each `times` times. `{{nth}}` is different in each of them. */
  together: z.array(requestStepSchema).min(1).max(5),
  times: z.number().int().min(1).max(20).default(8),
  /** How many of them may succeed. */
  atMost: z.number().int().min(1).max(100).default(1),
  /** At least so many must succeed: when everybody is refused, nothing works. */
  atLeast: z.number().int().min(0).max(100).default(1),
  /** How often the whole situation is tried, each time from `before` on. */
  rounds: z.number().int().min(1).max(10).default(1),
  /** Reads what is left afterwards, for `checks`. `succeeded` is the number of requests that worked. */
  after: z.array(stepSchema).max(10).default([]),
  checks: z.array(checkSchema).max(10).default([]),
}).refine(c => c.together.length * c.times > 1 && c.together.length * c.times <= 40, 'from 2 to 40 requests at the same moment')
  .refine(c => c.atLeast <= c.atMost, '`atLeast` is above `atMost`')
  .refine(c => c.atMost < c.together.length * c.times || c.checks.length > 0, 'when all may succeed, a check has to judge the result');
export const DERIVED = {
  negative: negativeSchema, 'boundary-value': boundarySchema, pairwise: pairwiseSchema,
  'state-transition': stateSchema, 'form-validation': formSchema, 'data-integrity': integritySchema,
  webhook: webhookSchema, idempotency: idempotencySchema, concurrency: concurrencySchema,
} as const;
export type DerivedSuite = keyof typeof DERIVED;
export type Derived = {[K in DerivedSuite]: z.infer<(typeof DERIVED)[K]>};
export const isDerived = (suite: string): suite is DerivedSuite => Object.hasOwn(DERIVED, suite);

/** Further findings of these types, next to the main class of the suite. */
export const DERIVED_CLASSES: {[K in DerivedSuite]: string[]} = {
  negative: ['wrong-input-accepted', 'wrong-input-crashes', 'no-reason-given', 'refused-but-changed'],
  'boundary-value': ['boundary-refused', 'boundary-crashes', 'boundary-result-wrong', 'boundary-refused-but-changed'],
  pairwise: ['forbidden-combination-accepted'],
  'state-transition': ['allowed-transition-refused', 'wrong-state', 'transition-crashes'],
  'form-validation': ['valid-input-refused', 'no-reason-shown', 'input-lost'],
  'data-integrity': ['duplicate-row', 'row-breaks-rule', 'total-differs'],
  webhook: ['webhook-not-processed', 'webhook-processed-twice', 'webhook-wrong-effect', 'webhook-crashes'],
  idempotency: ['retry-refused', 'retry-crashes', 'key-reused-for-other-request', 'key-shared-between-people'],
  concurrency: ['race-wrong-result', 'race-crashes', 'race-refuses-all'],
};

export type BoundaryCase = {value: unknown; shown: string; accept: boolean};
/** The limits, their neighbours, and one value of every other class. */
export function boundaryCases(b: Derived['boundary-value'], salt = 0): BoundaryCase[] {
  const digits = (String(b.step).split('.')[1] ?? '').length, at = (n: number) => Number(n.toFixed(digits));
  const numbers = new Set<number>();
  if (b.min !== undefined) for (const n of [-1, 0, 1]) numbers.add(at(b.min + n * b.step));
  if (b.max !== undefined) for (const n of [-1, 0, 1]) numbers.add(at(b.max + n * b.step));
  const inside = (n: number) => n >= (b.min ?? -Infinity) && n <= (b.max ?? Infinity);
  const text = (n: number) => Array.from({length: n}, (_, i) => b.characters[(i * 7 + salt + n + i % 5) % b.characters.length]).join('');
  const cases: BoundaryCase[] = [...numbers].sort((x, y) => x - y).filter(n => b.of === 'number' || n >= 0)
    .map(n => ({value: b.of === 'number' ? n : text(n), shown: b.of === 'number' ? `${b.field}=${n}` : `${b.field} with ${n} characters`, accept: inside(n)}));
  const more = (values: unknown[], accept: boolean) => values.map(value => ({value, shown: `${b.field}=${JSON.stringify(value)?.slice(0, 60)}`, accept}));
  return [...cases, ...more(b.accepted, true), ...more(b.refused, false)];
}

export type Combination = Record<string, unknown>;
type Factor = Derived['pairwise']['factors'][number];
/** A small list of combinations in which every pair of values of two options occurs. The same input gives the same list. */
export function allPairs(factors: Factor[]): Combination[] {
  const key = (a: number, i: number, b: number, j: number) => a < b ? `${a}.${i}|${b}.${j}` : `${b}.${j}|${a}.${i}`;
  const open = new Set<string>();
  factors.forEach((f, a) => factors.slice(a + 1).forEach((g, n) => f.values.forEach((_, i) => g.values.forEach((_, j) => open.add(key(a, i, a + 1 + n, j))))));
  const rows: Combination[] = [];
  while (open.size) {
    // Start from a pair that is still open, then give every other option the value that closes most pairs.
    const row = new Map<number, number>([...open][0].split('|').map(p => p.split('.').map(Number) as [number, number]));
    const closes = (a: number, i: number) => [...row].filter(([b, j]) => b !== a && open.has(key(a, i, b, j))).length;
    factors.forEach((f, a) => {
      if (row.has(a)) return;
      let best = rows.length % f.values.length;
      f.values.forEach((_, i) => { if (closes(a, i) > closes(a, best)) best = i; });
      row.set(a, best);
    });
    for (const [a, i] of row) for (const [b, j] of row) if (a < b) open.delete(key(a, i, b, j));
    rows.push(Object.fromEntries(factors.map((f, a) => [f.name, f.values[row.get(a)!]])));
  }
  return rows;
}
export const combinationText = (c: Combination, names = Object.keys(c)) => names.map(n => `${n}=${c[n] === null ? '(left out)' : c[n]}`).join(' ');

/** Takes the options that are left out (`null`) from the address and the body. */
export function leaveOut(step: ApiRequestStep, combination: Combination): ApiRequestStep {
  const gone = Object.keys(combination).filter(n => combination[n] === null).map(n => `{{${n}}}`);
  if (!gone.length) return step;
  const [path, query] = step.path.split(/\?(.*)/s);
  const kept = query?.split('&').filter(p => !gone.some(g => p.includes(g))).join('&');
  const strip = (v: unknown): unknown => Array.isArray(v) ? v.map(strip) : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).filter(([, x]) => !gone.includes(x as string)).map(([k, x]) => [k, strip(x)])) : v;
  return {...step, path: kept ? `${path}?${kept}` : path, ...(step.body === undefined ? {} : {body: strip(step.body)})};
}

type Machine = {states: {name: string}[]; events: {name: string; from: string[]; to: string}[]};
/** The shortest way of allowed events from the first state to this one. */
export function pathTo(m: Machine, state: string): string[] | undefined {
  const ways = new Map<string, string[]>([[m.states[0].name, []]]);
  for (const [at, way] of ways) for (const e of m.events) if (e.from.includes(at) && !ways.has(e.to)) ways.set(e.to, [...way, e.name]);
  return ways.get(state);
}

export type IntegrityRule = Derived['data-integrity']['rules'][number];
export type IntegrityVerdict = {status: 'passed' | 'failed' | 'blocked'; defectClass: string; judged: number; broken: number; detail: string; examples: unknown[]};
const CLASS_OF = {reference: 'orphan-row', unique: 'duplicate-row', row: 'row-breaks-rule', total: 'total-differs'} as const;
export function judgeIntegrity(r: IntegrityRule, values: Record<string, unknown>): IntegrityVerdict {
  const verdict = (status: IntegrityVerdict['status'], judged: number, bad: unknown[], detail: string): IntegrityVerdict =>
    ({status, defectClass: CLASS_OF[r.kind], judged, broken: bad.length, detail, examples: bad.slice(0, 5)});
  try {
    const read = (path: string, where?: string) => {
      const found = jsonPath(values, path);
      if (!Array.isArray(found)) throw Error(`${path} is not a list`);
      return where ? found.filter(it => evaluateExpression(where, {...values, it}) === true) : found;
    };
    const empty = (v: unknown) => v === undefined || v === null || v === '';
    let rows = read(r.rows, r.where), bad: unknown[] = [];
    // A column that no row has is a mistake in the rule, not an empty value.
    const has = (all: unknown[], field: string) => { if (all.length && all.every(x => jsonPath(x, field) === undefined)) throw Error(`no row of ${r.rows} has ${field}`); };
    let what = '';
    if (r.kind === 'reference') {
      has(rows, r.field);
      rows = rows.filter(x => !empty(jsonPath(x, r.field)));
      const known = new Set(read(r.in).map(x => String(x && typeof x === 'object' ? jsonPath(x, r.key ?? 'id') : x)));
      bad = rows.filter(x => !known.has(String(jsonPath(x, r.field))));
      what = `point to nothing in ${r.in}`;
    } else if (r.kind === 'unique') {
      r.fields.forEach(f => has(rows, f));
      const keyOf = (x: unknown) => JSON.stringify(r.fields.map(f => jsonPath(x, f)));
      rows = rows.filter(x => r.fields.every(f => !empty(jsonPath(x, f))));
      const seen = new Set<string>();
      bad = rows.filter(x => seen.has(keyOf(x)) || !seen.add(keyOf(x)));
      what = `repeat ${r.fields.join(' + ')} of another row`;
    } else if (r.kind === 'row') {
      bad = rows.filter(it => {
        const answer = evaluateExpression(r.rule, {...values, it});
        if (typeof answer !== 'boolean') throw Error('The rule does not answer yes or no');
        return !answer;
      });
      what = `break the rule: ${r.means}`;
    } else {
      has(rows, r.field);
      const number = (v: unknown, field: string) => {
        const n = typeof v === 'string' && v.trim() ? Number(v) : v;
        if (typeof n !== 'number' || !Number.isFinite(n)) throw Error(`${field} is not a number in every row`);
        return n;
      };
      const sums = new Map<string, number>(), parts = read(r.of, r.ofWhere);
      has(parts, r.link);
      for (const p of parts) sums.set(String(jsonPath(p, r.link)), (sums.get(String(jsonPath(p, r.link))) ?? 0) + (r.sum ? number(jsonPath(p, r.sum), r.sum) : 1));
      bad = rows.filter(x => Math.abs(number(jsonPath(x, r.field), r.field) - (sums.get(String(jsonPath(x, r.key))) ?? 0)) > 0.004)
        .map(x => ({row: x, expected: sums.get(String(jsonPath(x, r.key))) ?? 0}));
      what = `differ from the ${r.sum ? `sum of ${r.sum}` : 'number of rows'} in ${r.of}`;
    }
    if (!rows.length) return verdict('blocked', 0, [], `${r.rows} has no row to judge`);
    return verdict(bad.length ? 'failed' : 'passed', rows.length, bad, bad.length ? `${bad.length} of ${rows.length} rows ${what}` : 'holds');
  } catch (e) {
    return verdict('blocked', 0, [], `Could not be worked out: ${(e as Error).message}`.slice(0, 200));
  }
}

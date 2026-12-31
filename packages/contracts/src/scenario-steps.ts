import {z} from 'zod';

/** The steps of scenarios: requests, messages, passing time, control actions and browser pages. */
export const variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,40}$/).refine(v => !['it', 'true', 'false', 'null', '__proto__', 'constructor', 'prototype'].includes(v), 'Reserved name');
export const expression = z.string().min(1).max(500);
const aggregateSchema = z.strictObject({
  /** Name of the figure for later steps and checks. */
  name: variable,
  op: z.enum(['count', 'sum', 'min', 'max', 'first', 'last']),
  /** Path of a list among the answers kept so far, for example `orders.data.items`. */
  from: z.string().min(1).max(200),
  /** Which records count; the record is `it`. */
  where: expression.optional(),
  /** Path inside the record. Not used by `count`; `first` and `last` without it take the whole record. */
  field: z.string().min(1).max(200).optional(),
}).refine(a => a.field || !['sum', 'min', 'max'].includes(a.op), 'sum, min and max need a field');
export type Aggregate = z.infer<typeof aggregateSchema>;

/** What a step may keep from its answer. */
export const keeping = {
  /** Keeps the whole JSON answer under this name. */
  as: variable.optional(),
  /** Keeps single values: name to path in the answer. */
  keep: z.record(variable, z.string().min(1).max(200)).optional(),
  /** Figures worked out from the lists kept so far, in this order. A list, because the database does not keep the order of keys. */
  compute: z.array(aggregateSchema).min(1).max(20).optional(),
};
export const requestStepSchema = z.strictObject({
  /** Account that sends the request; without it nobody is signed in. */
  role: z.string().min(1).max(40).optional(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
  /** `{{name}}` is replaced by a kept value here and in `body`, `headers` and `expect.has`. `{{run}}` is new for every run. */
  path: z.string().startsWith('/').max(600),
  body: z.unknown().optional(),
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]+$/), z.string().max(300)).optional(),
  expect: z.strictObject({
    /** Default: any 2xx. */
    status: z.array(z.number().int().min(200).max(599)).min(1).optional(),
    /** Text the answer must contain. */
    has: z.array(z.string().min(1).max(300)).optional(),
    /** Paths that must exist in the JSON answer. */
    fields: z.array(z.string().min(1).max(200)).optional(),
  }).default({}),
  /** Asks again until the rule (the answer is `it`) is true, for work done in the background. When the time is over, the last answer is judged. GET only. */
  until: z.strictObject({rule: expression, within: z.number().int().min(1).max(180)}).optional(),
  ...keeping,
}).refine(s => !s.until || s.method === 'GET', '`until` repeats a request, so it must be a GET');
/**
 * Reads the test mailbox of the environment (`fixtures.mailbox`): messages that arrived since the scenario began. The answer is
 * `{count, messages: [{to, subject, text, otp, links, params}]}`, newest first; `params` are the values in its links. No message is an answer too (count 0); a check judges it.
 */
const mailStepSchema = z.strictObject({
  mail: z.strictObject({
    to: z.string().min(3).max(200),
    subject: z.string().min(1).max(200).optional(),
    /** Text the message must contain. */
    has: z.string().min(1).max(300).optional(),
    /** Seconds to wait for the first match. */
    within: z.number().int().min(1).max(180).default(30),
    /** Waits the whole time and counts every match: for "only once" and "none". */
    all: z.boolean().default(false),
  }),
  ...keeping,
});
/** Lets time pass in the target (`fixtures.control`, action `advance`). Everybody signs in again after it. */
const advanceStepSchema = z.strictObject({
  advance: z.strictObject({minutes: z.number().int().min(1).optional(), hours: z.number().int().min(1).optional(), days: z.number().int().min(1).max(1500).optional()})
    .refine(a => Object.keys(a).length > 0, 'Say how much time passes'),
});
/** Another action of the target's reviewed control, for example a payment message signed with the target's own test secret. */
const controlStepSchema = z.strictObject({
  control: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/).refine(a => a !== 'advance', 'Use an `advance` step'),
  args: z.record(z.string().max(60), z.unknown()).default({}),
  ...keeping,
});
export const locatorSchema = z.strictObject({
  role: z.enum(['button', 'link', 'heading', 'textbox', 'checkbox', 'radio', 'combobox', 'option', 'tab', 'menuitem', 'switch', 'dialog', 'searchbox', 'spinbutton', 'row', 'listitem']).optional(),
  /** Accessible name, with `role` only. */
  name: z.string().min(1).max(200).optional(),
  label: z.string().min(1).max(200).optional(),
  text: z.string().min(1).max(200).optional(),
  placeholder: z.string().min(1).max(200).optional(),
  css: z.string().min(1).max(300).optional(),
  /** Looks only inside the first element that fits this selector and, with `insideText`, contains the text. */
  inside: z.string().min(1).max(300).optional(),
  insideText: z.string().min(1).max(200).optional(),
  exact: z.boolean().optional(),
  /** Which match, from 0. Without it the first visible one. */
  nth: z.number().int().min(0).max(50).optional(),
}).refine(l => [l.role, l.label, l.text, l.placeholder, l.css].filter(Boolean).length === 1, 'Name one of role, label, text, placeholder or css')
  .refine(l => !l.name || l.role, '`name` needs `role`').refine(l => !l.insideText || l.inside, '`insideText` needs `inside`');
export type PageLocator = z.infer<typeof locatorSchema>;
const seconds = z.number().int().min(1).max(60);
export const actionSchema = z.union([
  /** An address of the web app itself. The page must answer below 400, or with `status`. */
  z.strictObject({open: z.string().startsWith('/').max(600), status: z.number().int().min(200).max(599).optional()}),
  z.strictObject({click: locatorSchema}),
  z.strictObject({fill: locatorSchema, with: z.string().max(2000)}),
  z.strictObject({choose: locatorSchema, option: z.string().min(1).max(200)}),
  z.strictObject({tick: locatorSchema}),
  z.strictObject({press: z.string().min(1).max(40)}),
  z.strictObject({reload: z.literal(true)}),
  z.strictObject({back: z.literal(true)}),
  /** Visible text that must appear. */
  z.strictObject({see: z.string().min(1).max(300), inside: z.string().min(1).max(300).optional(), within: seconds.default(15)}),
  /** Text that must be gone once the page is quiet. */
  z.strictObject({notSee: z.string().min(1).max(300), inside: z.string().min(1).max(300).optional(), within: seconds.default(5)}),
  /** The address must become this path (a query string is ignored). `*` matches one part. */
  z.strictObject({at: z.string().startsWith('/').max(300), within: seconds.default(15)}),
  /** Keeps the visible text or the value of a field as `values.<read>` of the answer. */
  z.strictObject({read: variable, of: locatorSchema}),
]);
export type PageAction = z.infer<typeof actionSchema>;
/**
 * Works in a real browser. Every person has an own browser window that stays open for the whole scenario: `window` names it (default: the
 * role), `role` signs in there first. The answer is `{path, title, text, values, calls: [{method, path, status}], caught}`; `text` is the visible text.
 */
export const pageStepSchema = z.strictObject({
  page: z.strictObject({
    window: z.string().regex(/^[a-z][A-Za-z0-9-]{0,30}$/).optional(),
    role: z.string().min(1).max(40).optional(),
    viewport: z.enum(['web-desktop', 'web-mobile']).default('web-desktop'),
    do: z.array(actionSchema).min(1).max(40),
    /** Waits for the page's own call to this address and keeps its JSON answer as `caught`. `*` matches one part. */
    catch: z.strictObject({method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), path: z.string().startsWith('/').max(300)}).optional(),
  }),
  ...keeping,
});
export type PageStep = z.infer<typeof pageStepSchema>;
/**
 * Requests at the same moment in the middle of a chain, for example a payment message that arrives several times at once. The answer is
 * `{succeeded, refused, crashed, answers: [{status, ok, body}]}`. Being refused is an answer too: a check judges what came of it.
 */
const togetherStepSchema = z.strictObject({
  /** Each is sent `times` times. `{{nth}}` is different in each of them. */
  together: z.array(requestStepSchema.refine(s => !s.until && !s.as && !s.keep && !s.compute && !Object.keys(s.expect).length,
    'a request sent together with others has no `expect`, `until`, `as`, `keep` or `compute`; use those of the whole step')).min(1).max(10),
  times: z.number().int().min(1).max(20).default(1),
  ...keeping,
}).refine(s => s.together.length * s.times > 1 && s.together.length * s.times <= 40, 'from 2 to 40 requests at the same moment');
export type TogetherStep = z.infer<typeof togetherStepSchema>;
export const stepSchema = z.union([requestStepSchema, mailStepSchema, advanceStepSchema, controlStepSchema, pageStepSchema, togetherStepSchema]);
export type ApiRequestStep = z.infer<typeof requestStepSchema>;
export type ApiScenarioStep = z.infer<typeof stepSchema>;
/** The requests of a step, also those it sends together. */
export const requestsIn = (s: ApiScenarioStep): ApiRequestStep[] => 'path' in s ? [s] : 'together' in s ? s.together : [];
export const advanceSeconds = (a: {minutes?: number; hours?: number; days?: number}) => 60 * ((a.minutes ?? 0) + 60 * ((a.hours ?? 0) + 24 * (a.days ?? 0)));

export const checkSchema = z.strictObject({
  /** Short stable name, the signature of the finding. */
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
  /** What must be true, in plain words. */
  means: z.string().min(3).max(300),
  rule: expression,
  /** Judges every record of this list (the record is `it`), not one time. A list without a matching record gives no answer. */
  each: z.string().min(1).max(200).optional(),
  where: expression.optional(),
}).refine(c => !c.where || c.each, '`where` needs `each`');
export type ApiScenarioCheck = z.infer<typeof checkSchema>;

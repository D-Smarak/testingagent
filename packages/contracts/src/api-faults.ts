import {z} from 'zod';
import {actionSchema, locatorSchema, stepSchema} from './scenario-steps.ts';

/**
 * What the `fault-injection` engine needs to know about one API target. It breaks something on purpose, looks at what a
 * user gets, and puts it back. The breaking itself is done by the environment's reviewed `fixtures.control`:
 *   fault   {service, mode: 'stopped' | 'frozen' | 'off'}   `off` ends the fault and answers when the service runs again
 *   backup  {}          saves the data the way the app's own instructions say; may answer numbers, for example `bytes`
 *   wipe    {}          loses the data, as a broken disk does
 *   restore {}          brings the backup back
 *   state   {}          a JSON object: part of the data -> a value that is the same only when the data is the same
 */
export const FAULT_SUITES = ['chaos-failover', 'backup-recovery', 'network-condition'] as const;
export type FaultSuite = (typeof FAULT_SUITES)[number];

/** Every defect class a suite can report. A class belongs to one suite only, so no check counts for two test types. */
export const FAULT_CLASSES: Record<FaultSuite, string[]> = {
  'chaos-failover': ['no-graceful-degradation', 'outage-not-reported', 'hangs-in-outage', 'internals-shown-in-outage', 'no-recovery-after-outage', 'work-lost-in-outage'],
  'backup-recovery': ['backup-failed', 'restore-failed', 'restore-incomplete', 'broken-after-restore'],
  'network-condition': ['stuck-when-offline', 'silent-when-offline', 'false-success-offline', 'input-lost-offline', 'no-recovery-online',
    'stuck-after-lost-answer', 'silent-after-lost-answer', 'done-twice', 'forgotten-after-lost-answer'],
};

const path = z.string().regex(/^\/(?!\/)/).max(600);
const role = z.string().min(1).max(40);
const read = z.strictObject({path, role: role.optional()});
const scenarioId = z.string().min(1).max(61);

const chaosSchema = z.strictObject({
  faults: z.array(z.strictObject({
    service: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
    /** `stopped`: it refuses connections. `frozen`: it takes them and never answers, which finds missing time limits. */
    mode: z.enum(['stopped', 'frozen']).default('stopped'),
    /**
     * What the app must do meanwhile. `works`: it does not need the service, so it answers as always. `refuses`: it needs the
     * service; it says so in time and shows no internals. `reports`: a readiness address, which must not say that all is well.
     */
    reads: z.array(read.extend({during: z.enum(['works', 'refuses', 'reports'])})).max(30).default([]),
    /** Scenarios of this target (by id): the fault begins before their `when` and ends before their `then`. What was accepted must still happen. */
    work: z.array(scenarioId).max(10).default([]),
  }).refine(f => f.reads.length || f.work.length, 'Name what to look at: reads or work')).min(1).max(20),
  /** An answer in an outage must come within this time. */
  maxAnswerMs: z.number().int().min(500).max(60_000).default(10_000),
  /** After the service is back, everything must work again within this time, without a restart by hand. */
  recoverySeconds: z.number().int().min(2).max(300).default(60),
});

const backupSchema = z.strictObject({
  /** Lists compared before and after through the API. */
  reads: z.array(read).max(30).default([]),
  /** Also compares every part that the control action `state` names. */
  state: z.boolean().default(false),
  /** Must answer 2xx after the restore: the app works with the restored data. */
  usable: z.array(read).max(30).default([]),
}).refine(b => b.reads.length || b.state, 'Name what to compare: reads or state');

const networkSchema = z.strictObject({
  actions: z.array(z.strictObject({
    /** Short name for the report. */
    name: z.string().min(1).max(80),
    /** The page of the action, as findings name it. */
    page: path,
    role: role.optional(),
    viewport: z.enum(['web-desktop', 'web-mobile']).default('web-mobile'),
    /** Prepares data through the API; `keep` makes values for the steps below. Runs anew for each condition. */
    given: z.array(stepSchema).max(30).default([]),
    /** Opens the page and fills it in, up to the last press. */
    open: z.array(actionSchema).min(1).max(40),
    press: locatorSchema,
    /** The button that repeats the action after a failure, when it is another one. */
    again: locatorSchema.optional(),
    /** The page's own request that does the work. `*` matches one part. */
    call: z.strictObject({method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']), path: z.string().startsWith('/').max(300)}),
    /** `offline`: no connection at the press, then it is back. `lost-answer`: the server does the work, its answer never arrives. */
    conditions: z.array(z.enum(['offline', 'lost-answer'])).min(1).default(['offline', 'lost-answer']),
    /** A number that grows by `by` each time the work is done: `field` is a number, for example a sum of money, or a list that is counted. */
    count: z.strictObject({path, role: role.optional(), field: z.string().min(1).max(200), by: z.number().int().min(1).default(1)}).optional(),
    /** The work must not be lost from sight: after a lost answer and a refresh, the page shows one of these texts. */
    remembers: z.array(z.string().min(1).max(200)).min(1).max(5).optional(),
  }).refine(a => !a.conditions.includes('lost-answer') || a.count, 'A lost answer needs `count`, to see whether the work was done twice')).min(1).max(20),
  /** By then the page must have told the user something. */
  tellsWithinSeconds: z.number().int().min(2).max(60).default(15),
});
export type NetworkAction = z.infer<typeof networkSchema>['actions'][number];

export const apiFaultsSchema = z.strictObject({chaos: chaosSchema.optional(), backup: backupSchema.optional(), network: networkSchema.optional()});
export type ApiFaults = z.infer<typeof apiFaultsSchema>;

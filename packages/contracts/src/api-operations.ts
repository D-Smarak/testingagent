import {z} from 'zod';

/**
 * What the `operations` engine needs to know about one API target: installing it, and what its log says. The environment's
 * reviewed `fixtures.control` does what only an operator can do:
 *   deploy  {step}   install    nothing is left of the app and its data; the current version is installed as its own instructions say
 *                    again      the same installation once more, over the first one
 *                    previous   an older version from nothing, with data and with settings the owner changed
 *                    upgrade    the current version over it, as a release does
 *                    rollback   back to the older version, as the app's instructions say
 *                    setting    {name, value}: start with this setting; null is a missing one
 *                    end        the normal app with its normal data. Also after a step that was cut off
 *                    Answers {started, says?, checks?}: whether it serves; its last words when not; named checks -> true or what is wrong
 *   deploy-state {}  part -> a value that is the same only when the part is the same. Settings are named `setting <name>`
 *   logs    {since}  {lines}: what the app wrote since that time (ISO), all of its services together
 *   fault            as in api-faults.ts, for `during`
 */
export const OPERATION_SUITES = ['installation-deployment', 'monitoring-logging'] as const;
export type OperationSuite = (typeof OPERATION_SUITES)[number];

/** Every defect class a suite can report. A class belongs to one suite only, so no check counts for two test types. */
export const OPERATION_CLASSES: Record<OperationSuite, string[]> = {
  'installation-deployment': ['install-failed', 'broken-after-install', 'install-not-repeatable', 'upgrade-failed', 'upgrade-loses-data', 'upgrade-loses-settings', 'broken-after-upgrade',
    'rollback-failed', 'rollback-loses-data', 'broken-after-rollback', 'starts-with-bad-setting', 'bad-setting-not-named'],
  'monitoring-logging': ['health-not-reported', 'event-not-logged', 'event-without-details', 'event-not-traceable', 'secret-in-log', 'no-alert'],
};

const path = z.string().regex(/^\/(?!\/)/).max(600);
const role = z.string().min(1).max(40);
const read = z.strictObject({path, role: role.optional()});
const setting = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/);
const text = z.string().min(1).max(200);

const installationSchema = z.strictObject({
  /** Must answer 2xx after a clean installation, which has no test accounts yet. */
  fresh: z.array(z.strictObject({path})).max(20).default([]),
  /** Installs a second time and compares `deploy-state`. */
  again: z.boolean().default(true),
  upgrade: z.strictObject({
    /** Must answer 2xx after the upgrade and after the rollback. */
    usable: z.array(read).max(30).default([]),
    /** Parts of `deploy-state` that the new version changes on purpose, each with the reason. */
    changes: z.record(text, text).default({}),
    /** The app has a way back, and it is tried. */
    rollback: z.boolean().default(false),
  }).optional(),
  /** Settings the app cannot work with. It must not serve with them, and must say which one is wrong. */
  settings: z.array(z.strictObject({name: setting, value: z.string().max(200).nullable().default(null)})).max(12).default([]),
});

const monitoringSchema = z.strictObject({
  /** Health addresses, and the parts of the system each must name. */
  health: z.array(z.strictObject({path, names: z.array(text).max(20).default([])})).max(10).default([]),
  events: z.array(z.strictObject({
    /** Short name for the report. */
    name: z.string().min(1).max(80),
    request: z.strictObject({method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), path, role: role.optional(), body: z.record(z.string(), z.unknown()).optional()}),
    /** The event happened only when the answer has one of these statuses. */
    status: z.array(z.number().int().min(100).max(599)).min(1).max(10),
    /** A service that is down while the request is sent. */
    during: z.strictObject({service: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/), mode: z.enum(['stopped', 'frozen']).default('stopped')}).optional(),
    /** One line of the log must contain all of these. Without it, only secrets are looked for. */
    logged: z.array(text).min(1).max(5).optional(),
    /** What that line must say too, so that it helps: which payment, which service. */
    details: z.array(text).min(1).max(5).optional(),
    /** That line must also carry the number the answer gives: a response header or a field of the body. */
    trace: z.union([z.strictObject({header: text}), z.strictObject({field: text})]).optional(),
    /** Fields of the body, of the answer as `answer.<field>`, or `run`, the made-up part of the address, whose values must never be in the log. */
    secrets: z.array(text).max(10).default([]),
    /** Somebody must be told: a message to this address arrives. */
    alert: z.strictObject({to: text, subject: text.optional(), withinSeconds: z.number().int().min(1).max(300).default(60)}).optional(),
  }).refine(e => e.logged || !e.trace && !e.details, 'Details and a trace are looked for in the line that `logged` describes')).max(40).default([]),
  /** The log may be written a little later. */
  waitSeconds: z.number().int().min(1).max(60).default(10),
}).refine(m => m.health.length || m.events.length, 'Name what to look at: health or events');

export const apiOperationsSchema = z.strictObject({installation: installationSchema.optional(), monitoring: monitoringSchema.optional()});
export type ApiOperations = z.infer<typeof apiOperationsSchema>;

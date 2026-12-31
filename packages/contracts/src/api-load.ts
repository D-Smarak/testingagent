import {z} from 'zod';
import {isLoopbackHost} from './environment.ts';

/**
 * What the `load` engine needs to know about one API target. Reads only: it repeats the declared GET addresses. The
 * limits below are hard, because a test machine is often shared; `watch` names what must not suffer meanwhile.
 */
export const LOAD_SUITES = ['load', 'stress', 'spike', 'soak', 'capacity'] as const;
export type LoadSuite = (typeof LOAD_SUITES)[number];

/** Every defect class a suite can report. A class belongs to one suite only, so no check counts for two test types. */
export const LOAD_CLASSES: Record<LoadSuite, string[]> = {
  load: ['slow-under-load', 'errors-under-load'],
  stress: ['no-recovery-after-overload', 'errors-under-stress'],
  spike: ['errors-in-spike', 'slow-after-spike'],
  soak: ['memory-growth', 'slower-over-time', 'errors-in-soak'],
  capacity: ['slow-query', 'many-queries', 'below-needed-capacity'],
};
/** No job sends more requests than this, whatever is declared. */
export const LOAD_MAX_REQUESTS = 20_000;

const path = z.string().regex(/^\/(?!\/)/).max(600);
const users = z.number().int().min(1).max(100);
const loopbackUrl = z.url().refine(u => /^http:$/.test(new URL(u).protocol) && isLoopbackHost(new URL(u).hostname), 'Only an http address on this machine');

export const apiLoadSchema = z.strictObject({
  operations: z.array(z.strictObject({
    path, role: z.string().min(1).max(40).optional(),
    /** The suites that use it; without this every suite does. */
    suites: z.array(z.enum(LOAD_SUITES)).min(1).optional(),
    /** 95 of 100 answers must come within this time while the expected number of people use the app. */
    maxP95Ms: z.number().int().min(20).max(20_000).default(1000),
  })).min(1).max(20),
  /** The number of people at once that the app must serve well. Each asks again as soon as the answer is there. */
  load: z.strictObject({users: users.default(10), seconds: z.number().int().min(2).max(60).default(8)}).prefault({}),
  /** More and more people, up to `users`; then the app is left alone and must answer normally within `recoverySeconds`. */
  stress: z.strictObject({users: users.default(60), stepSeconds: z.number().int().min(1).max(20).default(3), recoverySeconds: z.number().int().min(2).max(120).default(20)}).prefault({}),
  /** So many requests in the same moment, after silence. */
  spike: z.strictObject({requests: users.default(60), recoverySeconds: z.number().int().min(2).max(60).default(10)}).prefault({}),
  soak: z.strictObject({perSecond: z.number().min(0.5).max(50).default(5), seconds: z.number().int().min(10).max(1800).default(600)}).prefault({}),
  capacity: z.strictObject({
    users: users.default(32),
    /** The rate all operations together must reach; without it the reached rate is only reported. */
    neededPerSecond: z.number().min(0.1).max(1000).optional(),
    /** `maxQueryMs`: the time one statement may cost per answer, all its repeats together. */
    maxQueryMs: z.number().min(1).max(20_000).default(200), maxRowsRead: z.number().int().min(100).default(10_000), maxQueries: z.number().int().min(5).max(1000).default(50),
    /** Arguments for the control action `grow`, which adds synthetic records first: a slow query shows only with many. */
    grow: z.record(z.string(), z.number()).optional(),
    /** `grow` is called so often, with `part` 0, 1, ..., and the neighbours are looked at in between: adding data is heavy work too. */
    growParts: z.number().int().min(1).max(100).default(1),
  }).prefault({}),
  /**
   * Where numbers that must not grow for ever come from (memory, open connections): an address that answers a JSON
   * object of numbers, or the control action `measure` with the same answer.
   */
  measure: z.union([z.strictObject({path}), z.strictObject({control: z.literal(true)})]).optional(),
  /**
   * Which statements the database ran: `{items: [{sql, calls?, ms, rowsRead?}]}`, counted since the start, from an address
   * or the control action `queries`. `ms` and `rowsRead` are sums over `calls`.
   */
  queries: z.union([z.strictObject({path}), z.strictObject({control: z.literal(true)})]).optional(),
  /** Health addresses of other apps on this machine, asked once a second. A failure, an answer later than three times `maxMs`, or two
   * in a row later than `maxMs` stop the test. */
  watch: z.array(z.strictObject({name: z.string().min(1).max(60), url: loopbackUrl, maxMs: z.number().int().min(20).max(10_000).default(500)})).max(5).default([]),
  /** The test also stops when this machine has less memory available. */
  /**
   * The test begins when the processors of this machine are less busy than this (percent) and every watched app
   * answers in half its `maxMs`, for three seconds in a row, for example after a restore has restarted the app. After 90 seconds it gives up without an answer. 100 means: do not wait.
   */
  calmBelow: z.number().int().min(1).max(100).default(60),
  minFreeMb: z.number().int().min(100).max(64_000).default(700),
}).superRefine((l, ctx) => {
  if (l.soak.perSecond * l.soak.seconds * 1.5 > LOAD_MAX_REQUESTS) ctx.addIssue({code: 'custom', path: ['soak'], message: `A soak test may send at most ${LOAD_MAX_REQUESTS} requests, its second look included`});
});
export type ApiLoad = z.infer<typeof apiLoadSchema>;

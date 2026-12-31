import {codeSuiteClasses, type CodeSuite} from './code-tests.ts';
import {z} from 'zod';
import type {Engine} from './engines.ts';
import type {Assertion} from './incident.ts';
import {suiteClasses, type ScenarioSuite} from './api-scenario.ts';
import {SECURITY_CLASSES, type SecuritySuite} from './api-security.ts';
import {LOAD_CLASSES, type LoadSuite} from './api-load.ts';
import {FAULT_CLASSES, type FaultSuite} from './api-faults.ts';
import {OPERATION_CLASSES, type OperationSuite} from './api-operations.ts';
import {COMPARE_CLASSES, type CompareSuite} from './web-compare.ts';

/**
 * The standard QA test types, by the names a QA team uses. App-agnostic: facts about one app live in `targets/<project>/`.
 * This file says what exists (which engine runs a type, and which of its findings count for it). It never says that a
 * type works: `testTypeStatus` computes that from finished jobs, so a type without evidence cannot show as working.
 */
export const TEST_TYPE_GROUPS = {
  code: 'Code', api: 'API', functional: 'Functional', product: 'Product and business', security: 'Security',
  performance: 'Performance and reliability', experience: 'Experience', operations: 'Operations',
} as const;
export type TestTypeGroup = keyof typeof TEST_TYPE_GROUPS;

export type TestTypeRunner = {
  engine: Engine;
  /** Input every job of this type has. A caller may add other keys, but cannot change these. */
  input?: Record<string, unknown>;
  /** Defect classes that count for this type; a trailing `*` matches any ending. A class its engine cannot report yet belongs to the `gap`. */
  checks: string[];
};
export type TestType = {
  /** 1 to 64, the number in the owner's list. */
  id: number;
  /** Short name for commands and the database. */
  key: string;
  name: string;
  group: TestTypeGroup;
  runner?: TestTypeRunner;
  /** What the audit found missing: nothing runs the type yet, or the engine covers only a part of it. */
  gap?: string;
};

const matrix = (quality: {axe: 'off' | 'all'; vitals: boolean; headers: boolean; content?: boolean}) => ({mode: 'matrix', quality});
/** The written requirements of one kind, run by one engine; each kind has its own content rules and its own finding class. */
const requirements = (suite: ScenarioSuite): TestTypeRunner => ({engine: 'api-scenario', input: {suite}, checks: suiteClasses(suite)});
/** The project's own code, run by one engine; each suite has its own finding classes. */
const code = (suite: CodeSuite): TestTypeRunner => ({engine: 'code-tests', input: {suite}, checks: codeSuiteClasses(suite)});
/** Security checks against the running API; each suite has its own finding classes. */
const security = (suite: SecuritySuite): TestTypeRunner => ({engine: 'api-security', input: {suite}, checks: SECURITY_CLASSES[suite]});
/** The same reads by many people; each suite has its own finding classes. */
const load = (suite: LoadSuite): TestTypeRunner => ({engine: 'load', input: {suite}, checks: LOAD_CLASSES[suite]});
/** Something is broken on purpose; each suite has its own finding classes. */
const faults = (suite: FaultSuite): TestTypeRunner => ({engine: 'fault-injection', input: {suite}, checks: FAULT_CLASSES[suite]});
/** The app is installed or its log is read; each suite has its own finding classes. */
const operations = (suite: OperationSuite): TestTypeRunner => ({engine: 'operations', input: {suite}, checks: OPERATION_CLASSES[suite]});
/** Pages next to their approved pictures, in other browsers or languages; each suite has its own finding classes. */
const compare = (suite: CompareSuite): TestTypeRunner => ({engine: 'web-compare', input: {suite}, checks: COMPARE_CLASSES[suite]});
const PAGE_ONLY = matrix({axe: 'off', vitals: false, headers: false});

type Row = [key: string, name: string, runner?: TestTypeRunner, gap?: string];
const GROUPS: [TestTypeGroup, Row[]][] = [
  ['code', [
    ['unit', 'Unit testing', code('unit'), "Runs the project's own unit tests; writes none itself"],
    ['component', 'Component testing', code('component'), "Runs the project's own component tests; writes none itself"],
    ['integration', 'Integration testing', code('integration'), "Runs the project's own integration tests; writes none itself"],
    ['static-analysis', 'Static analysis', {engine: 'static-analysis', checks: ['semgrep-*', 'bandit-*', 'ruff-*', 'tsc-*', 'dart-*']}],
    ['mutation', 'Mutation testing', code('mutation'), 'JavaScript, TypeScript and Python, on the modules a project names'],
    ['code-coverage', 'Code coverage testing', code('code-coverage'), 'Line coverage with the node and pytest runners; not with vitest'],
    ['database-migration', 'Database and migration testing', code('database-migration'), 'SQLite files and Alembic on PostgreSQL; going back to an older version is not tested'],
    ['dependency-licence', 'Dependency and licence testing', {engine: 'image-scan', checks: ['vulnerable-dependency*']}, 'Licences: npm lock files and installed Python packages only'],
  ]],
  ['api', [
    ['api-response', 'API response testing', {engine: 'api-coverage', checks: ['server-error', 'transport-error', 'response-body', 'response-slow']}, 'Bodies are compared with the schema for successful answers only; an operation without a declared answer has no body check'],
    ['api-contract', 'API contract testing', {engine: 'api-contract', checks: ['contract-*', 'spec-drift']}],
    ['api-integration', 'API integration testing', requirements('api-integration'), 'Declared chains only'],
    ['api-fuzz', 'API fuzz testing', {engine: 'api-fuzz', checks: ['fuzz', 'fuzz-*']}],
    ['webhook', 'Webhook testing', requirements('webhook'), 'Declared messages only; the target must offer a way to sign one'],
    ['idempotency', 'Idempotency testing', requirements('idempotency'), 'Declared operations only'],
    ['concurrency', 'Concurrency and race testing', requirements('concurrency'), 'Declared situations only; a race that needs exact timing can stay unseen'],
    ['background-job', 'Background job and scheduler testing', requirements('background-job'), 'Declared jobs only, judged by their effect; the queue itself is not read'],
  ]],
  ['functional', [
    ['smoke', 'Smoke testing', {engine: 'web', input: {...PAGE_ONLY, health: true}, checks: ['navigation-failed', 'http-5xx', 'api-not-ready']}, 'The declared pages, and the health addresses the web target names in `health`'],
    ['sanity', 'Sanity testing', requirements('sanity'), 'Declared checks only; a change that no check covers is reported as not checked'],
    ['ui-functional', 'UI functional testing', requirements('ui-functional'), 'Declared controls only; pages without a scenario are opened by smoke and exploratory testing'],
    ['end-to-end', 'End-to-end testing', requirements('end-to-end'), 'Declared journeys only, in Chromium'],
    ['system', 'System testing', requirements('system'), 'Declared requirements only'],
    ['regression', 'Regression testing', requirements('regression'), 'Fixed bugs with a declared scenario only; a new fix needs one'],
    ['exploratory', 'Exploratory testing', {engine: 'web', input: {mode: 'explore'}, checks: ['dead-control', 'http-5xx', 'page-error']}],
    ['negative', 'Negative testing', requirements('negative'), 'Declared wrong requests only; random input is fuzz testing'],
    ['boundary-value', 'Boundary value and equivalence testing', requirements('boundary-value'), 'Declared limits only; limits are not read from the API schema'],
    ['pairwise', 'Pairwise testing', requirements('pairwise'), 'Declared options only'],
    ['state-transition', 'State transition testing', requirements('state-transition'), 'Declared states and events only, through the API'],
    ['form-validation', 'Form validation testing', requirements('form-validation'), 'Declared forms only, in Chromium'],
    ['data-integrity', 'Data integrity testing', requirements('data-integrity'), 'Declared rules only; the target must offer a way to read its rows'],
    ['multi-user', 'Multi-user and role testing', requirements('multi-user'), 'Declared situations only; people take turns, they do not act at the same moment (that is concurrency testing)'],
  ]],
  ['product', [
    ['product', 'Product testing', requirements('product'), 'Declared requirements only, through the API and served pages; no browser is driven'],
    ['user-acceptance', 'User acceptance testing', requirements('user-acceptance'), 'Declared requirements only, through the API and served pages; no browser is driven'],
    ['business-rule', 'Business rule testing', requirements('business-rule'), 'Declared requirements only, through the API and served pages; no browser is driven'],
    ['payment-reconciliation', 'Payment and financial reconciliation testing', requirements('payment-reconciliation'), 'Declared requirements only; the statement of a real payment provider is not read'],
    ['time-expiry', 'Time and expiry testing', requirements('time-expiry'), 'Declared requirements only; the target must offer a way to move its clock'],
    ['notification', 'Notification testing', requirements('notification'), 'Declared requirements only; email and text messages from a test mailbox, no push messages'],
    ['reporting-accuracy', 'Reporting and analytics accuracy testing', requirements('reporting-accuracy'), 'Declared requirements only, through the API and served pages; no browser is driven'],
    ['audit-trail', 'Audit trail and compliance testing', requirements('audit-trail'), 'Declared requirements only, through the API and served pages; no browser is driven'],
  ]],
  ['security', [
    ['authentication-session', 'Authentication and session testing', security('authentication-session'), 'Password sign-in only; passkeys, social sign-in and a password change are not tried'],
    ['authorization', 'Authorization testing', {engine: 'api-authz', checks: ['authn-missing', 'authz-*', 'idor-*']}],
    ['vulnerability-scan', 'Vulnerability scanning', {engine: 'infra-security', checks: ['django-debug', 'silk-exposed', 'api-docs-exposed', 'cors-credentials', 'missing-*', 'sourcemaps-exposed', 'storage-*', 'service-exposed-all-interfaces']}],
    ['penetration', 'Safe penetration testing', security('penetration'), 'Harmless probes on addresses and text fields; no weakness is used any further, and stored text is checked on the declared pages only'],
    ['sensitive-data', 'Sensitive data and privacy testing', security('sensitive-data'), 'Answers of the API to reads; texts inside pictures and documents are not read'],
    ['secret-configuration', 'Secret and configuration testing', {engine: 'repo-secrets', checks: ['secret-in-repo', 'unsafe-setting']}, 'Committed files only; the settings of a running server are not read'],
    ['rate-limit-abuse', 'Rate limit and abuse testing', security('rate-limit-abuse'), 'Sign-in and the declared requests'],
    ['file-upload', 'File upload testing', security('file-upload'), 'Declared uploads only; no virus scanner is tested'],
  ]],
  ['performance', [
    ['page-performance', 'Page performance testing', {engine: 'web', input: matrix({axe: 'off', vitals: true, headers: false}), checks: ['cwv-*', 'long-tasks']}],
    ['load', 'Load testing', load('load'), 'Declared reads only; nobody buys or pays under load yet'],
    ['stress', 'Stress testing', load('stress'), 'Declared reads only, at most 100 people at once'],
    ['spike', 'Spike testing', load('spike'), 'Declared reads only, at most 100 requests at once'],
    ['soak', 'Soak testing', load('soak'), 'At most 30 minutes, so a very slow leak stays unseen; growth needs a declared `measure`'],
    ['capacity', 'Capacity and slow query testing', load('capacity'), 'Statements need a declared `queries`; the highest rate is that of the test machine, not of the live one'],
    ['chaos-failover', 'Chaos and failover testing', faults('chaos-failover'), 'Declared services only, one at a time; the failure of a whole machine is not tested'],
    ['backup-recovery', 'Backup and recovery testing', faults('backup-recovery'), 'The steps the target declares; whether the live system really makes its backups is not seen'],
    ['network-condition', 'Network condition and offline testing', faults('network-condition'), 'Declared actions only: no connection and a lost answer; a slow connection is not tested yet'],
  ]],
  ['experience', [
    ['visual-regression', 'Visual regression testing', compare('visual-regression'), 'Pages the target names, against pictures a person approved; a page without one has no verdict'],
    ['responsive', 'Responsive testing', {engine: 'web', input: PAGE_ONLY, checks: ['horizontal-overflow', 'content-cut-off', 'clipped-dialog', 'overlay-covers-heading']}],
    ['cross-browser', 'Cross-browser compatibility testing', compare('cross-browser'), 'Firefox and WebKit against Chromium when a page opens; clicking through is not compared. WebKit is the engine of Safari, not Safari itself'],
    ['accessibility', 'Accessibility testing', {engine: 'web', input: matrix({axe: 'all', vitals: false, headers: false}), checks: ['a11y-violation']}],
    ['usability', 'Usability testing', {engine: 'ux-review', checks: ['ux-*']}, 'Judges stored pictures of single pages with a vision model; whether people finish a task is not measured'],
    ['localization', 'Localization testing', compare('localization'), 'Missing translations, unfilled places, garbled letters, language mark and cut-off text; whether a translation is right needs a person'],
    ['content-link-seo', 'Content, link and SEO testing', {engine: 'web', input: matrix({axe: 'off', vitals: false, headers: false, content: true}), checks: ['broken-image', 'http-4xx', 'broken-link', 'missing-description', 'missing-main-heading', 'general-title', 'dead-end']}, 'At most 80 links per run, links to other sites are not followed; dead ends are found signed out and in English only'],
  ]],
  ['operations', [
    ['installation-deployment', 'Installation and deployment testing', operations('installation-deployment'), 'The steps the target declares; the live server and its release script are not touched'],
    ['monitoring-logging', 'Monitoring and logging testing', operations('monitoring-logging'), 'Declared events only; what an outside monitoring service would see is not tested'],
  ]],
];

export const TEST_TYPES: TestType[] = GROUPS.flatMap(([group, rows]) => rows.map(([key, name, runner, gap]) => ({key, name, group, runner, gap})))
  .map((t, i) => ({id: i + 1, ...t}));
const BY_KEY = new Map(TEST_TYPES.map(t => [t.key, t]));
/** By short name, number or full name ("accessibility", "59", "Accessibility testing"). */
export function findTestType(ref: string): TestType | undefined {
  const wanted = ref.trim().toLowerCase();
  return BY_KEY.get(wanted) ?? TEST_TYPES.find(t => String(t.id) === wanted || t.name.toLowerCase() === wanted);
}
export const testTypeKeySchema = z.string().refine(key => BY_KEY.has(key), 'Unknown test type');

/** Engines no test type starts, each with the reason. A test keeps this and TEST_TYPES complete over every engine. */
export const ENGINES_WITHOUT_TEST_TYPE: Partial<Record<Engine, string>> = {
  playwright: 'Phase 1 smoke check; the web engine replaces it',
  maestro: 'Mobile', artemis: 'Mobile', install: 'Mobile', 'flutter-build': 'Mobile', 'flutter-test': 'Mobile', 'mobile-flow': 'Mobile',
  'android-profile': 'Mobile', 'mobile-explore': 'Mobile', 'mobile-scenario': 'Mobile', 'apk-audit': 'Mobile', 'apk-import': 'Mobile', 'ios-explore': 'Mobile',
  command: 'Phase 1 projects only; unit testing uses code-tests',
  repair: 'Changes code, tests nothing',
  'api-race': 'Repeats one fixed request; concurrency testing uses scenarios, which prepare and look at the result',
  'api-oracles': "One app's routes are built in; the start for payment and session testing",
  'ws-auth': 'WebSocket sign-in only; a part of authentication testing',
  'ws-scenario': 'Chat delivery only; a part of multi-user testing',
  diagnose: 'Explains findings', investigate: 'Answers questions', 'prompt-tune': "Tunes TestingAgent's own prompts", 'log-correlate': 'Labels findings of other jobs',
  'session-web': 'Interactive session for developers', 'session-mobile': 'Interactive session for developers',
  'repro-gate': 'Confirms one finding', 'repro-gate-mobile': 'Confirms one finding',
};

/** Whether an assertion's defect class belongs to a type. */
export const countsFor = (runner: Pick<TestTypeRunner, 'checks'>, defectClass: string) =>
  runner.checks.some(c => c.endsWith('*') ? defectClass.startsWith(c.slice(0, -1)) : c === defectClass);

/**
 * Marks a project as a bench fixture. The planted version lists its defects, each for exactly one test type; the clean
 * twin is the same app without them. Jobs on a bench never count as the proof on a real target.
 */
export const benchSchema = z.discriminatedUnion('variant', [
  z.strictObject({variant: z.literal('planted'), defects: z.array(z.strictObject({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,40}$/),
    testType: testTypeKeySchema,
    defectClass: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
    /** Exact probe location of the finding. */
    location: z.string().min(1).max(300),
    /** Text the finding's signature must contain, so another finding of the same class on the page does not count. */
    signature: z.string().min(1).max(200).optional(),
  })).min(1).max(300)}),
  z.strictObject({variant: z.literal('clean'), twinOf: z.string().min(1).max(120)}),
  /** A bench whose defects change from run to run. Its jobs prove nothing about a test type. */
  z.strictObject({variant: z.literal('experiment')}),
]).superRefine((bench, ctx) => {
  if (bench.variant !== 'planted') return;
  const ids = new Set<string>(), owner = new Map<string, string>();
  bench.defects.forEach((d, i) => {
    if (ids.has(d.id)) ctx.addIssue({code: 'custom', message: 'Planted defect ids must be unique', path: ['defects', i, 'id']});
    ids.add(d.id);
    const key = [d.defectClass, d.location, d.signature].join(' '), other = owner.get(key);
    if (other && other !== d.testType) ctx.addIssue({code: 'custom', message: `The same defect is planted for ${other} and ${d.testType}; each type needs its own`, path: ['defects', i]});
    owner.set(key, d.testType);
    const runner = findTestType(d.testType)?.runner;
    if (runner && !countsFor(runner, d.defectClass)) ctx.addIssue({code: 'custom', message: `${d.defectClass} does not count for ${d.testType}`, path: ['defects', i, 'defectClass']});
  });
});
export type Bench = z.infer<typeof benchSchema>;

export type PlantedDefect = Extract<Bench, {variant: 'planted'}>['defects'][number];
export const showsDefect = (a: Assertion, d: PlantedDefect) => a.status === 'failed' && a.probe.defectClass === d.defectClass && a.probe.location === d.location
  && (!d.signature || !!a.signature?.includes(d.signature));

/** What one bench job ended with. `blocked` jobs keep their reason. */
export type BenchJob = {id: string; status: string; summary: string | null; assertions: Assertion[]};
export type BenchRow = {
  key: string; result: 'pass' | 'incomplete' | 'cannot-run';
  found: string[]; missed: string[];
  /** Findings of this type on the clean version. */
  falseAlarms: {location: string; defectClass: string; signature: string}[];
  /** Why there is no complete answer: no engine, a job that did not finish, or no check on the clean version. */
  notes: string[]; jobs: {planted: string | null; clean: string | null};
};
/** Scores one type from its job on the planted bench and its job on the clean twin. A job that did not finish finds nothing. */
export function scoreBench(type: TestType, defects: PlantedDefect[], jobs: {planted?: BenchJob; clean?: BenchJob}): BenchRow {
  const own = defects.filter(d => d.testType === type.key), notes: string[] = [];
  const ids = {planted: jobs.planted?.id ?? null, clean: jobs.clean?.id ?? null};
  if (!type.runner) return {key: type.key, result: 'cannot-run', found: [], missed: own.map(d => d.id), falseAlarms: [], notes: [type.gap ?? 'No engine'], jobs: ids};
  const counted = (variant: 'planted' | 'clean') => {
    const job = jobs[variant];
    if (job && ['passed', 'failed'].includes(job.status)) return job.assertions.filter(a => countsFor(type.runner!, a.probe.defectClass));
    notes.push(`${variant}: ${job ? `job ${job.status}${job.summary ? `, ${job.summary}` : ''}` : 'no job'}`);
    return undefined;
  };
  const planted = counted('planted') ?? [], clean = counted('clean');
  const found = own.filter(d => planted.some(a => showsDefect(a, d))).map(d => d.id);
  const falseAlarms = (clean ?? []).filter(a => a.status === 'failed').map(a => ({location: a.probe.location, defectClass: a.probe.defectClass, signature: a.signature ?? ''}));
  if (clean && !clean.some(a => a.status === 'passed' || a.status === 'failed')) notes.push('clean: no check of this type reported a result');
  const missed = own.map(d => d.id).filter(id => !found.includes(id));
  return {key: type.key, result: own.length && !missed.length && !falseAlarms.length && !notes.length ? 'pass' : 'incomplete', found, missed, falseAlarms, notes, jobs: ids};
}

/** One job that was started as a test type, as the coordinator stores it. */
export type TestTypeJob = {
  id: string; testType: string; engine: string; input: Record<string, unknown>; status: string; at: string;
  project: string; bench?: Bench; assertions: Assertion[];
  /** Counted findings that nobody has looked at yet. */
  untriaged: number;
};
export type TestTypeState = 'working' | 'partial' | 'missing' | 'not-applicable';
export type TestTypeProof = {ok: boolean; jobId: string | null; project: string | null; reason: string};
export type TestTypeStatus = {
  id: number; key: string; name: string; group: TestTypeGroup; state: TestTypeState; engine: Engine | null;
  lastRun: {jobId: string; status: string; project: string; at: string} | null;
  /** Job ids of the proofs that hold, in the order planted, clean, target. Three of them means working. */
  evidence: string[];
  proofs: {planted: TestTypeProof; clean: TestTypeProof; target: TestTypeProof};
  gap: string | null;
};

/** Key order does not matter: Postgres jsonb does not keep it. */
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && same((a as any)[k], (b as any)[k]));
};
/** The job really ran the type as it is defined now; a changed definition makes older evidence void. A run of chosen requirements (`only`) is no run of the type. */
const ranAsDefined = (runner: TestTypeRunner, job: TestTypeJob) =>
  job.engine === runner.engine && job.input?.only === undefined && Object.entries(runner.input ?? {}).every(([k, v]) => same(job.input?.[k], v));

const NO_JOB: TestTypeProof = {ok: false, jobId: null, project: null, reason: 'No finished job'};
type Judged = {ok: boolean; reason: string};

function judge(runner: TestTypeRunner, job: TestTypeJob): Judged {
  const counted = job.assertions.filter(a => countsFor(runner, a.probe.defectClass));
  const failed = counted.filter(a => a.status === 'failed');
  if (job.bench?.variant === 'planted') {
    const planted = job.bench.defects.filter(d => d.testType === job.testType);
    if (!planted.length) return {ok: false, reason: 'The bench has no planted defect for this type'};
    const missed = planted.filter(d => !failed.some(a => showsDefect(a, d)));
    return missed.length ? {ok: false, reason: `Missed ${missed.map(d => d.id).join(', ')}`} : {ok: true, reason: `Found ${planted.map(d => d.id).join(', ')}`};
  }
  if (job.bench) {
    if (failed.length) return {ok: false, reason: `${failed.length} false alarm(s) on the clean version`};
    if (job.status !== 'passed') return {ok: false, reason: 'The job on the clean version did not pass'};
    return counted.some(a => a.status === 'passed') ? {ok: true, reason: 'Silent on the clean version'} : {ok: false, reason: 'No check of this type ran on the clean version'};
  }
  if (!counted.some(a => a.status === 'passed' || a.status === 'failed')) return {ok: false, reason: 'No check of this type ran on the target'};
  if (job.untriaged) return {ok: false, reason: `${job.untriaged} finding(s) not triaged`};
  return {ok: true, reason: failed.length ? `${failed.length} finding(s), all triaged` : 'No findings'};
}

/**
 * The state of every type, from its jobs only. For each proof the newest finished job counts, so a check that stops
 * finding its planted defect loses the state again. A clean job counts only for the twin of the planted bench.
 * `notApplicable` is one project's own list (type key to reason); evidence on that project is then not needed or used.
 */
export function testTypeStatus(jobs: TestTypeJob[], notApplicable: Record<string, string> = {}, types: TestType[] = TEST_TYPES): TestTypeStatus[] {
  const newestFirst = [...jobs].sort((a, b) => b.at.localeCompare(a.at));
  return types.map(t => {
    const own = newestFirst.filter(j => j.testType === t.key);
    const last = own[0];
    const usable = t.runner ? own.filter(j => ['passed', 'failed'].includes(j.status) && ranAsDefined(t.runner!, j)) : [];
    const prove = (job?: TestTypeJob): TestTypeProof => job ? {jobId: job.id, project: job.project, ...judge(t.runner!, job)} : NO_JOB;
    const plantedJob = usable.find(j => j.bench?.variant === 'planted');
    const planted = prove(plantedJob);
    const clean = prove(usable.find(j => j.bench?.variant === 'clean' && j.bench.twinOf === plantedJob?.project));
    const target = prove(usable.find(j => !j.bench));
    const evidence = [planted, clean, target].filter(p => p.ok).map(p => p.jobId!);
    const state: TestTypeState = Object.hasOwn(notApplicable, t.key) ? 'not-applicable' : !t.runner ? 'missing' : evidence.length === 3 ? 'working' : 'partial';
    return {
      id: t.id, key: t.key, name: t.name, group: t.group, state, engine: t.runner?.engine ?? null,
      lastRun: last ? {jobId: last.id, status: last.status, project: last.project, at: last.at} : null,
      evidence, proofs: {planted, clean, target}, gap: state === 'not-applicable' ? notApplicable[t.key] : t.gap ?? null,
    };
  });
}

/** Turns `{testType, ...}` into the job it stands for. The type decides the engine and its fixed input. */
export function applyTestType(body: unknown): unknown {
  if (!body || typeof body !== 'object' || (body as any).testType === undefined) return body;
  const b = body as {testType: unknown; engine?: unknown; input?: Record<string, unknown>};
  const type = findTestType(String(b.testType));
  if (!type) throw Error(`Unknown test type ${String(b.testType).slice(0, 60)}`);
  if (!type.runner) throw Error(`${type.name} cannot run yet: ${type.gap}`);
  if (b.engine !== undefined && b.engine !== type.runner.engine) throw Error(`${type.name} runs on ${type.runner.engine}, not ${String(b.engine).slice(0, 40)}`);
  const fixed = type.runner.input ?? {};
  for (const [k, v] of Object.entries(fixed))
    if (b.input?.[k] !== undefined && !same(b.input[k], v)) throw Error(`${type.name} fixes the input "${k}"`);
  return {...b, testType: type.key, engine: type.runner.engine, input: {...b.input, ...fixed}};
}

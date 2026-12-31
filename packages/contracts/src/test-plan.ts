import {z} from 'zod';
import {ENGINE_POLICY, type Engine} from './engines.ts';
import {isLoopbackKind, type EnvironmentKind} from './environment.ts';
import {fileAreas, type AreaTarget, type Comparison, type Side} from './change.ts';
import type {Assertion} from './incident.ts';
import {TEST_TYPE_GROUPS, TEST_TYPES, applyTestType, countsFor, findTestType, type TestType, type TestTypeGroup} from './test-types.ts';

/**
 * The run selector: one request says which test types to run on a project, and every way to start a test (CLI,
 * dashboard, chat, CI, another agent) sends this same request. This file is pure: it turns a request into an ordered
 * list. The coordinator adds the policy decision, the time and the cost, and runs the list one job at a time.
 */
const typeRef = z.string().trim().min(1).max(80);
const fileName = z.string().min(1).max(500);
export const testSelectionSchema = z.discriminatedUnion('mode', [
  /** One or several types by short name, number or full name, run in the order given. */
  z.strictObject({mode: z.literal('types'), types: z.array(typeRef).min(1).max(64)}),
  z.strictObject({mode: z.literal('group'), groups: z.array(z.enum(Object.keys(TEST_TYPE_GROUPS) as [TestTypeGroup, ...TestTypeGroup[]])).min(1).max(8)}),
  /** Everything, e.g. the first full test of a project. */
  z.strictObject({mode: z.literal('all')}),
  /** What did not pass: in one run, or without `runId` in the newest job of each type on the project. */
  z.strictObject({mode: z.literal('failed'), runId: z.uuid().optional()}),
  /** What a change can affect, from the names of its files. `source` says where they come from, e.g. "pull request 12". */
  z.strictObject({mode: z.literal('changed'), files: z.array(fileName).max(5000), source: z.string().max(300).optional()}),
  /** Everything, the most useful first, learned from earlier jobs (`learned-order.ts`); with `minutes` only what fits. Changed files move what they affect forward. */
  z.strictObject({mode: z.literal('next'), minutes: z.number().positive().max(10_000).optional(), files: z.array(fileName).max(5000).optional(), source: z.string().max(300).optional()}),
]);
const commit = z.string().regex(/^[0-9a-f]{40}$/, 'must be a full commit id');
/**
 * Run the tests with findings on the version before the change too, to tell new findings from old ones. The version
 * before either runs in another local environment of the project, or the environment's `fixtures.version` script
 * switches the app between the two commits.
 */
export const compareSchema = z.union([
  z.strictObject({environment: z.string().min(1).max(40)}),
  z.strictObject({base: commit, head: commit}),
]);
export type TestSelection = z.infer<typeof testSelectionSchema>;

export const testRunRequestSchema = z.strictObject({
  /** Project name or id. */
  project: z.string().min(1).max(120),
  /** Without it: every loopback environment of the project. Any other environment must be named. */
  environment: z.string().min(1).max(40).optional(),
  /** Only this target; types that need no target still run. */
  target: z.string().min(1).max(80).optional(),
  select: testSelectionSchema,
  /** Types to leave out of the selection, e.g. everything except performance. They are not listed as skipped: the user does not want them. */
  except: z.array(typeRef).max(64).optional(),
  /** Extra engine input per test type, by the same names as `types`. */
  input: z.record(typeRef, z.record(z.string(), z.unknown())).default({}),
  compare: compareSchema.optional(),
});
export type TestRunRequest = z.infer<typeof testRunRequestSchema>;

export type PlannedTest = {
  testType: string; name: string; engine: Engine | null; environment: string | null; targetId: string | null;
  input: Record<string, unknown>; action: 'run' | 'skip';
  /** Why the type is in the plan; for a skipped one, why it does not run. */
  reason: string;
};
/** One test that did not pass before, with the input it had. */
export type FailedTest = {testType: string; environment: string | null; targetId: string | null; status: string; input: Record<string, unknown>};

/** What a job of this engine runs on: a web or API target, or the project as a whole (its code or stored pictures). */
export const targetKindOf = (engine: Engine): 'web' | 'api' | 'project' => engine === 'web' || engine === 'web-compare' ? 'web' : /^(api-|infra-|load$|fault-injection$|operations$)/.test(engine) ? 'api' : 'project';
export const READS_CODE: readonly Engine[] = ['static-analysis', 'code-tests', 'image-scan', 'repo-secrets'];

/**
 * The order when the user gives none: smoke first, because the rest means little when the app does not answer; then by
 * number; then what can disturb the app (fuzz, race); performance last, so its load does not slow the others.
 */
const rank = (t: TestType) => t.key === 'smoke' ? 0 : t.group === 'performance' ? 3 : t.runner && ENGINE_POLICY[t.runner.engine] === 'destructive' ? 2 : 1;
export const inDefaultOrder = (types: TestType[]) => [...types].sort((a, b) => rank(a) - rank(b) || a.id - b.id);

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|py|rb|go|java|kt|cs|php|rs|dart|swift|c|cc|cpp|scala)$/i;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec|e2e|cypress)\/|[._-](test|spec)\.\w+$|(^|\/)test_[^/]+\.py$/i;
/** Text about the project. Code in a folder called docs or authors is still code. */
const DOCS = /\.(md|rst|adoc)$|(^|\/)(licen[cs]e|changelog|authors|codeowners)(\.txt)?$|(^|\/)docs?\/.*\.(txt|pdf|png|jpe?g|gif|svg|webp)$/i;
/** Which types a changed file can affect. General file and folder names only; a file may match several rules. */
const CHANGE_RULES: [test: RegExp, what: string, types: string[]][] = [
  [CODE, 'code', ['static-analysis', 'secret-configuration', 'unit', 'smoke', 'sanity', 'regression']],
  [/\.(tsx|jsx|vue|svelte|css|scss|sass|less|html|htm|hbs|ejs|erb|jinja2?)$|(^|\/)(templates|components|pages|views|public|static|assets)\//i, 'web page', ['smoke', 'component', 'ui-functional', 'responsive', 'accessibility', 'visual-regression', 'cross-browser', 'content-link-seo', 'page-performance']],
  [/(^|\/|[._-])(api|routes?|routers?|controllers?|endpoints?|serializers?|viewsets?|handlers?|graphql|openapi|swagger)([._/-]|$)|(^|\/)(views|urls|schema)\.py$/i, 'API', ['smoke', 'api-response', 'api-contract', 'api-integration', 'api-fuzz', 'authorization', 'negative']],
  [/auth|login|sign-?in|session|permission|(^|[/._-])(roles?|acl|rbac|jwt|oauth|password|otp|mfa)([/._-]|$)/i, 'sign-in or permission', ['authentication-session', 'authorization', 'multi-user', 'rate-limit-abuse']],
  [/payment|checkout|wallet|ledger|refund|payout|invoice|billing|settlement|promotion|discount|coupon|voucher|(^|[/._-])(orders?|money|balance|prices?|pricing|tax)([/._-]|$)/i, 'money', ['payment-reconciliation', 'business-rule', 'idempotency', 'concurrency', 'data-integrity', 'end-to-end']],
  [/webhook/i, 'webhook', ['webhook', 'idempotency']],
  [/(^|\/)(migrations?|alembic|prisma|db\/migrate)\/|\.sql$|(^|[/._-])models?([/._-]|$)/i, 'database', ['database-migration', 'data-integrity', 'api-response']],
  [/(^|\/)(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|requirements[^/]*\.(txt|in)|poetry\.lock|uv\.lock|pyproject\.toml|pipfile(\.lock)?|gemfile(\.lock)?|go\.(mod|sum)|cargo\.(toml|lock)|pom\.xml|build\.gradle(\.kts)?|composer\.(json|lock)|pubspec\.(yaml|lock))$/i, 'dependency', ['dependency-licence', 'static-analysis', 'unit', 'smoke']],
  [/(^|\/)(dockerfile[^/]*|containerfile|[^/]*compose[^/]*\.ya?ml|nginx[^/]*|caddyfile|\.gitlab-ci\.yml|\.env\.example)$|(^|\/)(\.github|deploy|deployment|helm|k8s|terraform|infra|ops)\/|\.tf$/i, 'deployment', ['secret-configuration', 'vulnerability-scan', 'dependency-licence', 'installation-deployment', 'smoke']],
  [/(^|\/)(config|settings)(\/|\.\w+$)|\.(toml|ini|ya?ml|conf)$/i, 'configuration', ['secret-configuration', 'vulnerability-scan', 'smoke']],
  [/(^|\/)(locales?|i18n|translations?|lang|messages)\/|\.(po|arb|xliff)$/i, 'translation', ['localization', 'content-link-seo', 'responsive']],
  [/(^|[/._-])(e?mails?|sms|notifications?|push)([/._-]|$)/i, 'notification', ['notification']],
  [/(^|[/._-])(tasks?|workers?|celery|cron|jobs?|schedulers?|queues?)([/._-]|$)/i, 'background job', ['background-job', 'time-expiry']],
  // Code that takes or keeps files is often called files, media or storage and nowhere upload. Pictures in such a folder are not code.
  [/upload|attachment|(^|[/._-])(files?|media|storage|photos?|avatars?)([/._-].*)?\.(tsx?|jsx?|mjs|cjs|vue|svelte|py|rb|go|java|kt|cs|php|rs|dart|swift|scala)$/i, 'upload', ['file-upload']],
  [/(^|[/._-])(reports?|analytics|exports?|statistics)([/._-]|$)/i, 'report', ['reporting-accuracy']],
  [/audit/i, 'audit', ['audit-trail']],
  [/logging|sentry|health|metrics|monitor/i, 'monitoring', ['monitoring-logging']],
];

/** The types a change can affect, each with the reason. Documentation affects nothing; an unknown file gets a basic check. */
export function affectedTestTypes(files: string[]): Map<string, {reason: string; files: string[]}> {
  const hits = new Map<string, {what: Set<string>; files: Set<string>}>();
  const add = (type: string, what: string, file: string) => {
    const h = hits.get(type) ?? {what: new Set(), files: new Set()};
    hits.set(type, h);
    h.what.add(what);
    h.files.add(file);
  };
  for (const file of new Set(files.map(f => f.replace(/\\/g, '/')))) {
    if (TEST_FILE.test(file)) {
      for (const t of ['unit', 'component', 'integration', 'code-coverage']) add(t, 'test', file);
      continue;
    }
    if (DOCS.test(file)) continue;
    const rules = CHANGE_RULES.filter(([test]) => test.test(file));
    for (const [, what, types] of rules) for (const t of types) add(t, what, file);
    if (!rules.length) for (const t of ['smoke', 'sanity']) add(t, 'other', file);
  }
  return new Map([...hits].map(([type, h]) => {
    const [first] = h.files;
    return [type, {files: [...h.files], reason: `Changed ${[...h.what].join(', ')} file${h.files.size === 1 ? '' : 's'}: ${first}${h.files.size > 1 ? ` and ${h.files.size - 1} more` : ''}`}];
  }));
}

export type PlanProject = {
  environments: {name: string; kind: EnvironmentKind; fixtures?: {version?: unknown}}[];
  targets: ({kind: string; environment: string} & AreaTarget)[];
  /** Number of declared repositories. */
  repos: number;
  notApplicable: Record<string, string>;
};

export type TestProjectSummary = {
  name: string;
  environments: {name: string; kind: EnvironmentKind}[];
  targets: {id: string; kind: string; environment: string}[];
};
/** Allowlist fields for test discovery. A manifest also holds account references and, for a bench project, the answers. */
export function testProjectSummaries(rows: {name: string; config?: Partial<TestProjectSummary>}[]): TestProjectSummary[] {
  return rows.map(({name, config}) => ({
    name,
    environments: (config?.environments ?? []).map(({name, kind}) => ({name, kind})),
    targets: (config?.targets ?? []).map(({id, kind, environment}) => ({id, kind, environment})),
  }));
}
const refuse = (message: string) => Object.assign(Error(message), {statusCode: 400});
const mustFind = (ref: string) => findTestType(ref) ?? (() => { throw refuse(`Unknown test type ${ref.slice(0, 60)}. See: testingagent test-types`); })();

/** The ordered list for a request. Nothing is dropped silently: what cannot run is listed with the reason. */
export function planTests(project: PlanProject, request: TestRunRequest, failed: FailedTest[] = []): PlannedTest[] {
  const {select} = request;
  const {compare} = request;
  const before = compare && 'environment' in compare ? project.environments.find(e => e.name === compare.environment) : undefined;
  if (compare && 'environment' in compare && !(before && isLoopbackKind(before.kind))) throw refuse(`The version before the change must run in a local environment of the project; ${compare.environment} is none`);
  const environments = request.environment
    ? project.environments.filter(e => e.name === request.environment)
    : project.environments.filter(e => isLoopbackKind(e.kind) && e !== before);
  if (before && environments.includes(before)) throw refuse('Both versions cannot be the same environment');
  if (!environments.length) throw refuse(request.environment ? `Unknown environment ${request.environment}` : 'Name the environment: this project has no local one');
  if (request.target && !project.targets.some(t => t.id === request.target && environments.some(e => e.name === t.environment)))
    throw refuse(`Unknown target ${request.target} in ${environments.map(e => e.name).join(', ')}`);
  const inputs = new Map(Object.entries(request.input).map(([ref, value]) => [mustFind(ref).key, value]));

  const unwanted = new Set((request.except ?? []).map(ref => mustFind(ref).key));
  const plan: PlannedTest[] = [];
  const skip = (t: TestType, reason: string) => void plan.push({testType: t.key, name: t.name, engine: t.runner?.engine ?? null, environment: null, targetId: null, input: {}, action: 'skip', reason});
  const run = (t: TestType, environment: string, targetId: string | null, reason: string, base: Record<string, unknown> = {}) => {
    const input = {...base, ...inputs.get(t.key)};
    try {
      applyTestType({testType: t.key, input});
    } catch (e) {
      throw refuse((e as Error).message);
    }
    plan.push({testType: t.key, name: t.name, engine: t.runner!.engine, environment, targetId, input, action: 'run', reason});
  };
  const cannotRun = (t: TestType) => Object.hasOwn(project.notApplicable, t.key) ? `Not applicable to this project: ${project.notApplicable[t.key]}` : t.runner ? undefined : `Cannot run yet: ${t.gap}`;
  /** `only`: the web targets a change belongs to; undefined for all. */
  const expand = (t: TestType, reason: string, base: Record<string, unknown> = {}, only?: Set<string>) => {
    if (unwanted.has(t.key)) return;
    const no = cannotRun(t);
    if (no) return skip(t, no);
    const kind = targetKindOf(t.runner!.engine);
    if (compare && kind === 'project') return skip(t, 'Reads the code or stored pictures, not the running app, so the two versions cannot be compared with it');
    // Stored pictures belong to the target whose pages were opened; the job itself has none.
    const pictures = t.runner!.engine === 'ux-review' && request.target ? project.targets.find(x => x.id === request.target && environments.some(e => e.name === x.environment)) : undefined;
    if (pictures) return run(t, pictures.environment, null, reason, {...base, sourceTarget: pictures.id});
    if (kind === 'project') return READS_CODE.includes(t.runner!.engine) && !project.repos ? skip(t, 'The project declares no repository') : run(t, environments[0].name, null, reason);
    const targets = project.targets.filter(x => x.kind === kind && environments.some(e => e.name === x.environment) && (!request.target || x.id === request.target));
    if (!targets.length) return skip(t, request.target ? `Target ${request.target} is not ${kind === 'web' ? 'a web' : 'an API'} target` : `The project has no ${kind === 'web' ? 'web' : 'API'} target in ${environments.map(e => e.name).join(', ')}`);
    const near = kind === 'web' && !request.target && only ? targets.filter(x => only.has(x.id)) : [];
    for (const x of near.length ? near : targets) {
      if (compare && 'base' in compare && !environments.find(e => e.name === x.environment)?.fixtures?.version) skip(t, `The environment ${x.environment} declares no fixtures.version, so the app cannot be switched to another commit`);
      else run(t, x.environment, x.id, reason, base);
    }
  };

  if (select.mode === 'failed') {
    const wanted = failed.filter(f => !request.target || !f.targetId || f.targetId === request.target);
    for (const t of inDefaultOrder([...new Set(wanted.map(f => f.testType))].flatMap(key => unwanted.has(key) ? [] : findTestType(key) ?? [])))
      for (const f of wanted.filter(f => f.testType === t.key)) {
        const no = cannotRun(t);
        if (no) skip(t, no);
        else if (f.environment && !environments.some(e => e.name === f.environment)) skip(t, `Last time: ${f.status}, in ${f.environment}, which this request leaves out; name it to repeat it`);
        else if (f.targetId && !project.targets.some(x => x.id === f.targetId)) skip(t, `Target ${f.targetId} is no longer in the project`);
        else run(t, f.environment ?? environments[0].name, f.targetId, `Last time: ${f.status}`, Object.fromEntries(Object.entries(f.input).filter(([k]) => !Object.hasOwn(t.runner?.input ?? {}, k))));
      }
  } else if (select.mode === 'changed') {
    const affected = affectedTestTypes(select.files);
    for (const t of inDefaultOrder(TEST_TYPES.filter(t => affected.has(t.key)))) {
      const {reason, files} = affected.get(t.key)!;
      // One shared file can touch every page, so then every target stays in.
      const areas = fileAreas(files, project.targets.filter(x => x.kind === 'web' && environments.some(e => e.name === x.environment)));
      expand(t, reason, t.key === 'sanity' && select.files.length <= 1000 ? {changed: select.files} : {}, areas.every(a => a.targets.length) ? new Set(areas.flatMap(a => a.targets)) : undefined);
    }
  } else if (select.mode === 'types') {
    for (const t of new Set(select.types.map(mustFind))) expand(t, 'Asked for');
  } else {
    const chosen = select.mode !== 'group' ? TEST_TYPES : TEST_TYPES.filter(t => select.groups.includes(t.group));
    for (const t of inDefaultOrder(chosen)) expand(t, select.mode !== 'group' ? 'Full test' : `Group: ${TEST_TYPE_GROUPS[t.group]}`);
  }
  return plan;
}

export type TestRunItemStatus = 'pending' | 'running' | 'passed' | 'failed' | 'blocked' | 'interrupted' | 'cancelled' | 'skipped';
export type TestRunStatus = 'running' | 'stopped' | 'finished';
export type TestRunResult = 'passed' | 'failed' | 'incomplete';
/** How many checks of a job stayed without an answer, and the most common reason. Empty when all answered. */
function noAnswer(counted: Assertion[]): string {
  const reasons = new Map<string, number>();
  for (const a of counted) if (a.status === 'blocked') {
    // The same reason on many addresses is one reason.
    const reason = (a.title ?? a.signature ?? '').replace(/^Inconclusive: /, '').replace(/\/[^\s,]+/g, '…').slice(0, 120) || 'no reason given';
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  const total = [...reasons.values()].reduce((n, x) => n + x, 0);
  if (!total) return '';
  const [reason, times] = [...reasons].sort((a, b) => b[1] - a[1])[0];
  return `${total} of ${counted.length} checks gave no answer, ${total === times ? '' : `${times} of them `}because: ${reason}.`;
}

function countedAssertions(testType: string, assertions: Assertion[]): Assertion[] {
  const runner = findTestType(testType)?.runner;
  return runner ? assertions.filter(a => countsFor(runner, a.probe.defectClass)) : [];
}

export const failedTestAssertions = (testType: string, assertions: Assertion[]) =>
  countedAssertions(testType, assertions).filter(a => a.status === 'failed');

/**
 * What a finished job says about its test type. One engine serves several types, so a job can fail on a finding that
 * belongs to another type; and a job without any check of the type has not tested it, whatever its status says.
 * Findings always show, also when the job could not finish; a pass needs a complete job.
 */
export function typeOutcome(testType: string, job: {status: string; assertions: Assertion[]; summary: string | null; truncated?: boolean}): {status: TestRunItemStatus; findings: number; note: string | null} {
  const {summary} = job;
  const counted = countedAssertions(testType, job.assertions);
  const findings = counted.filter(a => a.status === 'failed').length;
  const ended = job.status === 'passed' || job.status === 'failed';
  const open = noAnswer(counted);
  if (findings) return {status: 'failed', findings, note: ended ? [open, summary].filter(Boolean).join(' ') || null : `The job did not finish (${job.status}), so there may be more. ${summary ?? ''}`.trim()};
  if (!ended) return {status: job.status as TestRunItemStatus, findings: 0, note: summary};
  if (job.truncated || open) return {status: 'blocked', findings: 0, note: ['Only a part of the checks gave an answer.', open, summary].filter(Boolean).join(' ')};
  if (!counted.some(a => a.status === 'passed')) return {status: 'blocked', findings: 0, note: `No check of this type reported a result. ${summary ?? ''}`.trim()};
  const others = job.assertions.filter(a => a.status === 'failed').length;
  return {status: 'passed', findings: 0, note: others ? `Nothing of this type; the same job has ${others} finding(s) of other types` : summary};
}
/** Findings win over missing answers. A type the user asked for by name that could not run leaves the run incomplete. */
export function testRunResult(mode: TestSelection['mode'], items: {status: TestRunItemStatus}[], comparison?: Comparison | null): TestRunResult {
  const has = (...s: TestRunItemStatus[]) => items.some(i => s.includes(i.status));
  // With a comparison, only what the change brought in fails the run; what nobody could decide leaves it incomplete.
  if (comparison ? comparison.counts.new : has('failed')) return 'failed';
  if (comparison) return comparison.counts.unclear || comparison.counts.unsteady || has('pending', 'running', 'blocked', 'interrupted', 'cancelled') || (mode === 'types' && has('skipped')) || !has('passed', 'failed') ? 'incomplete' : 'passed';
  return has('pending', 'running', 'blocked', 'interrupted', 'cancelled') || (mode === 'types' && has('skipped')) || !has('passed') ? 'incomplete' : 'passed';
}
/** Items a resumed run does again: everything planned that has no answer yet. */
export const isUnfinished = (status: TestRunItemStatus) => ['pending', 'running', 'blocked', 'interrupted', 'cancelled'].includes(status);

/** Where a time or cost estimate comes from. */
export type EstimateSource = 'project' | 'other projects' | 'default';
export function changePlan(select: {files: string[]; source?: string}, targets: PlanProject['targets']): ChangePlan {
  const files = fileAreas([...new Set(select.files)], targets.filter(t => t.kind === 'web')), areas = new Map<string, {files: number; targets: Set<string>}>();
  for (const f of files) if (f.targets.length) {
    const name = f.words.join(' '), area = areas.get(name) ?? {files: 0, targets: new Set<string>()};
    areas.set(name, area);
    area.files++;
    for (const t of f.targets) area.targets.add(t);
  }
  return {source: select.source ?? null, files: files.length, elsewhere: files.filter(f => !f.targets.length).map(f => f.file),
    areas: [...areas].map(([name, a]) => ({name, files: a.files, targets: [...a.targets]})).sort((a, b) => b.files - a.files)};
}

export type EstimatedTest = PlannedTest & {
  seconds: number; secondsFrom: EstimateSource;
  /** Money for model calls. null: the type can call a model and was never run here, so nobody knows. */
  costUsd: number | null;
};
export type ChangePlan = {
  source: string | null; files: number;
  /** Parts of the app the files belong to, by the words they share with the targets. */
  areas: {name: string; files: number; targets: string[]}[];
  /** Files that belong to no known part: shared code, the server side, tests. */
  elsewhere: string[];
};
export type TestPlan = {project: string; mode: TestSelection['mode']; change?: ChangePlan; items: EstimatedTest[]; totals: {run: number; skip: number; seconds: number; costUsd: number; costUnknown: number}};

/** Used until a type has run once: measured on the bench shop, rounded up. */
export const DEFAULT_SECONDS: Partial<Record<Engine, number>> = {web: 150, 'web-compare': 300, 'ux-review': 180, 'api-fuzz': 300, 'static-analysis': 90, 'code-tests': 180, 'image-scan': 120};
export const FALLBACK_SECONDS = 45;

export type TestRunItem = {
  position: number; testType: string; name: string; environment: string | null; targetId: string | null; status: TestRunItemStatus;
  reason: string; estimateSeconds: number; jobId: string | null; note: string | null; findings: number;
  /** Only in a run that compares two versions: the changed one (head) or the one before (base), and which try. */
  side: Side | null; round: number;
};
export type TestRunView = {
  id: string; project: string; mode: TestSelection['mode']; status: TestRunStatus; result: TestRunResult | null;
  createdBy: string; createdAt: string; finishedAt: string | null; items: TestRunItem[];
  /** What is new in the changed version; null until the run ends, or when it compares nothing. */
  comparison: Comparison | null;
};

export type RunFindingIncident = {id: string; status: string; seenBeforeRun: boolean};
export type RunFinding = {
  title: string; severity: NonNullable<Assertion['severity']>; defectClass: string; location: string;
  expected?: Assertion['expected']; actual?: Assertion['actual'];
  testTypes: string[]; targets: string[]; jobIds: string[]; incident: RunFindingIncident | null;
  occurrences: number;
};
export type RunUnansweredTest = Pick<TestRunItem, 'position' | 'testType' | 'environment' | 'targetId' | 'status' | 'jobId' | 'side' | 'round' | 'reason'>;
export type TestRunFindings = {
  runId: string; status: TestRunStatus; result: TestRunResult | null;
  findings: RunFinding[]; unanswered: RunUnansweredTest[];
  /** Matches the sum of typeOutcome finding counts across the jobs, before deduplication. */
  occurrences: number;
};
export type RunFindingJob = {
  id: string; testType: string; targetId: string | null; status: string; summary: string | null; truncated: boolean;
  assertions: Assertion[];
};

/** Group by the same identity used by incidents, even when an assertion did not open one. */
export function groupRunFindings(jobs: RunFindingJob[], keyOf: (job: RunFindingJob, a: Assertion) => string, incidents: ReadonlyMap<string, RunFindingIncident>) {
  const grouped = new Map<string, RunFinding>();
  let occurrences = 0;
  for (const job of jobs) for (const a of failedTestAssertions(job.testType, job.assertions)) {
    const key = keyOf(job, a), severity = a.severity ?? 'P2';
    const finding = grouped.get(key) ?? {
      title: a.title || `${a.probe.defectClass} at ${a.probe.location} (${a.probe.deviceProfile})`,
      severity, defectClass: a.probe.defectClass, location: a.probe.location,
      testTypes: [], targets: [], jobIds: [], incident: incidents.get(key) ?? null, occurrences: 0,
    };
    if (severity < finding.severity) finding.severity = severity;
    if (finding.expected === undefined) finding.expected = a.expected === undefined ? a.feature?.expected : a.expected;
    if (finding.actual === undefined) finding.actual = a.actual;
    if (!finding.testTypes.includes(job.testType)) finding.testTypes.push(job.testType);
    if (job.targetId && !finding.targets.includes(job.targetId)) finding.targets.push(job.targetId);
    if (!finding.jobIds.includes(job.id)) finding.jobIds.push(job.id);
    finding.occurrences++;
    occurrences++;
    grouped.set(key, finding);
  }
  return {findings: [...grouped.values()], occurrences};
}

export function unansweredRunTests(items: TestRunItem[], jobs: RunFindingJob[]): RunUnansweredTest[] {
  const byId = new Map(jobs.map(job => [job.id, job]));
  return items.flatMap(({position, testType, environment, targetId, status, jobId, side, round, note, reason}) => {
    const job = jobId ? byId.get(jobId) : undefined;
    const outcome = job && typeOutcome(testType, job);
    const unanswered = job && noAnswer(countedAssertions(testType, job.assertions));
    const partial = [unanswered, job?.truncated && 'The job reported truncated checks.',
      job && outcome?.findings && !['passed', 'failed'].includes(job.status) && outcome.note].filter(Boolean).join(' ');
    if (['passed', 'failed'].includes(status) && !partial) return [];
    return [{position, testType, environment, targetId, status, jobId, side, round,
      reason: partial || note || (status === 'skipped' ? reason : outcome?.note) || `Test is ${status}.`}];
  });
}

import path from 'node:path';
import type {Command} from 'commander';
import {adminApi, projectByName, show} from '../api.ts';
import {run} from '../../../worker/src/runtime.ts';
import {RUN_EXIT, TEST_TYPE_GROUPS, type Comparison, type TestPlan, type TestRunFindings, type TestRunRequest, type TestRunView, type TestSelection} from '../../../contracts/src/index.ts';

export type SelectionOptions = {
  group?: string; all?: boolean; failed?: boolean | string; next?: boolean | string; changed?: boolean; repo?: string; base?: string; head?: string; pr?: string; files?: string; compare?: boolean | string;
  requirement?: string; except?: string; env?: string; target?: string; input?: string; dryRun?: boolean; json?: boolean; wait?: boolean;
};
const list = (value: string) => value.split(',').map(s => s.trim()).filter(Boolean);

export const selectionOptions = (command: Command) => command
  .option('--group <names>', `All types of a group, comma separated: ${Object.keys(TEST_TYPE_GROUPS).join(', ')}`)
  .option('--all', 'Every test type that fits the project')
  .option('--failed [run]', 'Only what did not pass: in this test run, or in the newest job of each type')
  .option('--next [minutes]', 'The most useful tests first, learned from earlier runs; with a number only what fits in that many minutes. With --changed, --base or --pr, what the change affects moves forward')
  .option('--changed', 'Only the types a change can affect: uncommitted files, or with --base everything since that commit or branch')
  .option('--repo <path>', 'Git checkout for --changed (default: the current folder)')
  .option('--base <ref>', 'Compare with this commit or branch')
  .option('--head <ref>', 'With --base: the change ends at this commit or branch instead of the files in the checkout')
  .option('--pr <pull request>', 'The files of a GitHub pull request: a number (of the checkout in --repo), owner/name#number, or its address')
  .option('--compare [environment]', 'Also run what fails on the version before the change, and say which findings are new. That version runs in this environment, or without a name the environment is switched between both commits')
  .option('--files <list>', 'Changed files, comma separated, instead of asking Git')
  .option('--except <types>', 'Leave these test types out, comma separated')
  .option('--requirement <ids>', 'Only these written requirements or flows of the project, by id, comma separated')
  .option('--dry-run', 'Only show the plan: order, time and cost')
  .option('--json', 'Print JSON');

const isChange = (o: SelectionOptions) => !!(o.changed || o.files || o.base || o.head || o.repo || o.pr);
export const hasSelection = (types: string[], o: SelectionOptions) => !!(types.length || o.group || o.all || o.failed || o.next || o.requirement || isChange(o) || o.dryRun);

/** Reads names only and takes no Git lock, so a checkout in use is not disturbed. */
export const changedFiles = async (repo: string, base?: string, head?: string): Promise<string[]> => (await gitChange(repo, base, head)).files;

/** A change: its files, what to call it, and its two commits when both are commits (uncommitted files belong to none). */
export type Change = {files: string[]; source: string; base?: string; head?: string};
type Exec = typeof run;
const checkout = (repo: string) => path.resolve(process.env.TESTINGAGENT_CWD ?? '.', repo);
async function gitChange(repo: string, base?: string, head?: string): Promise<Change> {
  const git = async (...args: string[]) => {
    const r = await run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', checkout(repo), ...args], {timeout: 60_000, reportTruncation: true});
    if (r.code !== 0) throw Error(`git ${args[0]} failed: ${r.stderr.trim().slice(0, 300)}`);
    if (r.truncated) throw Error('Too many changed files to read; name them with --files or use a closer --base');
    return r.stdout;
  };
  if (base?.startsWith('-') || head?.startsWith('-')) throw Error('--base and --head must be a commit or branch');
  if (head && !base) throw Error('--head needs --base');
  const from = base ? (await git('merge-base', base, head ?? 'HEAD')).trim() : 'HEAD';
  const to = head && (await git('rev-parse', '--verify', head + '^{commit}')).trim();
  const names = to ? await git('diff', '--name-only', '--no-renames', '-z', from, to, '--')
    : await git('diff', '--name-only', '--no-renames', '-z', from, '--') + await git('ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--', ':/');
  const files = [...new Set(names.split('\0').filter(Boolean))];
  if (to) return {files, source: `${head} since ${base}`, base: from, head: to};
  const dirty = !!(await git('status', '--porcelain', '-z')).length;
  return {files, source: base ? `the checkout since ${base}` : 'uncommitted files', ...(base && !dirty ? {base: from, head: (await git('rev-parse', 'HEAD')).trim()} : {})};
}

/** The files and commits of a GitHub pull request, read with the user's own `gh` sign-in. Nothing is written there. */
export async function pullRequestChange(ref: string, repo = '.', exec: Exec = run): Promise<Change> {
  const m = /^(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#].*)?|(?:([\w.-]+\/[\w.-]+))?#?(\d+))$/.exec(ref);
  if (!m) throw Error('--pr must be a number, owner/name#number, or the address of a GitHub pull request');
  const gh = async (...args: string[]) => {
    const r = await exec('gh', args, {cwd: checkout(repo), timeout: 60_000, reportTruncation: true} as any);
    if (r.code !== 0) throw Error(`gh could not read the pull request: ${r.stderr.trim().slice(0, 300)}`);
    if ((r as any).truncated) throw Error('The pull request is too big to read; name its files with --files');
    return r.stdout.trim();
  };
  const slug = m[1] ?? m[3] ?? await gh('repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'), number = m[2] ?? m[4];
  const pr = JSON.parse(await gh('api', `repos/${slug}/pulls/${number}`, '--jq', '{base: .base.sha, head: .head.sha, files: .changed_files}'));
  // The old name of a renamed file counts too, as with Git.
  const files = (await gh('api', '--paginate', `repos/${slug}/pulls/${number}/files?per_page=100`, '--jq', '.[] | .filename, (.previous_filename // empty)')).split('\n').filter(Boolean);
  if (pr.files > 3000) throw Error('GitHub lists only 3000 files of a pull request; use --repo with --base and --head');
  // The branch may have started before the newest commit of its base.
  const base = await gh('api', `repos/${slug}/compare/${pr.base}...${pr.head}?per_page=1`, '--jq', '.merge_base_commit.sha');
  return {files: [...new Set(files)], source: `pull request ${slug}#${number}`, base, head: pr.head};
}

/** The change the options describe. Undefined when they name none, or only a list of files. */
export async function changeOf(o: SelectionOptions): Promise<Change | undefined> {
  if (!isChange(o)) return undefined;
  if (o.pr) {
    if (o.base || o.head || o.files) throw Error('--pr brings its own files and commits; leave out --base, --head and --files');
    return pullRequestChange(o.pr, o.repo);
  }
  return o.files ? undefined : gitChange(o.repo ?? '.', o.base, o.head);
}

export async function selectionOf(types: string[], o: SelectionOptions, change?: Change): Promise<TestSelection> {
  // With --compare a change may only name the two versions, while the tests are chosen in another way.
  const versions = !!o.next || (!!o.compare && !o.changed && !o.files && !!(types.length || o.group || o.all));
  const chosen = [types.length > 0, !!o.group, !!o.all, !!o.failed, !!o.next, isChange(o) && !versions].filter(Boolean).length;
  if (chosen !== 1) throw Error('Choose one of: test types by name, --group, --all, --failed, --next, --changed');
  if (types.length) return {mode: 'types', types: types.flatMap(list)};
  if (o.group) return {mode: 'group', groups: list(o.group) as Extract<TestSelection, {mode: 'group'}>['groups']};
  if (o.all) return {mode: 'all'};
  if (o.failed) return {mode: 'failed', ...(typeof o.failed === 'string' ? {runId: o.failed} : {})};
  if (o.next) {
    const minutes = typeof o.next === 'string' ? Number(o.next) : undefined;
    if (minutes !== undefined && !(minutes > 0)) throw Error('--next takes a number of minutes');
    const from = o.files ? {files: list(o.files)} : change ?? await changeOf(o);
    return {mode: 'next', ...(minutes ? {minutes} : {}), ...(from ? {files: from.files, ...('source' in from ? {source: from.source} : {})} : {})};
  }
  if (o.files) return {mode: 'changed', files: list(o.files)};
  const {files, source} = change ?? (await changeOf(o))!;
  return {mode: 'changed', files, source};
}
export function compareOf(o: SelectionOptions, change?: Change): TestRunRequest['compare'] {
  if (!o.compare) return undefined;
  if (typeof o.compare === 'string') return {environment: o.compare};
  if (!change?.base || !change.head) throw Error('--compare needs two commits: --pr, or --base with --head or a checkout without uncommitted files. Or name the environment that runs the version before: --compare <environment>');
  return {base: change.base, head: change.head};
}

const duration = (seconds: number) => seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
const place = (i: {targetId: string | null}) => i.targetId ? ` on ${i.targetId}` : '';
export function formatPlan(plan: TestPlan): string {
  const t = plan.totals, runs = plan.items.filter(i => i.action === 'run'), skipped = plan.items.filter(i => i.action === 'skip');
  const cost = `$${t.costUsd.toFixed(2)}${t.costUnknown ? ` plus an unknown cost for ${t.costUnknown} test(s) that use a model and never ran here` : ''}`;
  const lines = [`Plan for ${plan.project}: ${t.run} test(s) one after another, about ${duration(t.seconds)}, model cost ${cost}`];
  if (plan.change) {
    const {source, files, areas, elsewhere} = plan.change;
    lines.push(`Change: ${source ? source + ', ' : ''}${files} file(s)`, ...areas.slice(0, 12).map(a => `  ${a.name}: ${a.files} file(s), belongs to ${a.targets.join(', ')}`),
      ...(areas.length > 12 ? [`  and ${areas.length - 12} more parts`] : []), ...(elsewhere.length ? [`  ${elsewhere.length} file(s) belong to no known part, for example ${elsewhere[0]}. A test chosen because of such a file runs on every part; "--target" limits it`] : []));
  }
  runs.forEach((i, n) => lines.push(`${String(n + 1).padStart(3)}. ${i.name}${place(i)}: ${duration(i.seconds)}${i.secondsFrom === 'default' ? ' (guess, never ran)' : i.secondsFrom === 'other projects' ? ' (from other projects)' : ''}${i.costUsd === null ? ', cost unknown' : i.costUsd ? `, $${i.costUsd.toFixed(2)}` : ''}. ${i.reason}`));
  if (skipped.length) lines.push('', `Not run (${skipped.length}):`, ...skipped.map(i => `  -  ${i.name}: ${i.reason}`));
  return lines.join('\n');
}
export const itemLine = (i: TestRunView['items'][number]) =>
  `${String(i.position).padStart(3)}. ${i.status.padEnd(11)} ${i.name}${place(i)}${i.side === 'base' ? ' (version before)' : ''}${i.round > 1 ? ' (second try)' : ''}${i.findings ? `: ${i.findings} finding(s)` : ''}${i.jobId ? `  job ${i.jobId}` : ''}${i.note ? `\n     ${i.note.slice(0, 300)}` : ''}`;
const VERDICT = {new: 'New with this change', unclear: 'Not decided', unsteady: 'Comes and goes', old: 'There before the change'};
export function formatComparison({findings, counts}: Comparison): string[] {
  const lines = [`Compared with the version before: ${counts.new} new, ${counts.old} there before, ${counts.unclear} not decided, ${counts.unsteady} come(s) and go(es)`];
  for (const v of ['new', 'unclear', 'unsteady', 'old'] as const) {
    const of = findings.filter(f => f.verdict === v), shown = v === 'new' ? of : of.slice(0, 10);
    if (of.length) lines.push(`${VERDICT[v]}:`, ...shown.map(f => `  -  ${f.severity ? f.severity + ' ' : ''}${f.title} (${f.location}; found ${f.head[0]} of ${f.head[1]}, before ${f.base[0]} of ${f.base[1]})${v === 'old' ? '' : `. ${f.why}`}${v === 'new' && f.jobId ? `  job ${f.jobId}` : ''}`),
      ...(of.length > shown.length ? [`  and ${of.length - shown.length} more; "--json" has all`] : []));
  }
  return lines;
}
export function formatRun(r: TestRunView): string {
  const ran = r.items.filter(i => i.status !== 'skipped'), skipped = r.items.length - ran.length;
  const open = ran.filter(i => !['passed', 'failed'].includes(i.status)).length;
  return [`Test run ${r.id} on ${r.project}: ${r.result ?? r.status}`, ...ran.map(itemLine), ...(r.comparison ? formatComparison(r.comparison) : []),
    ...(skipped ? [`Not run: ${skipped} type(s) that cannot run on this project yet; "test-runs show ${r.id} --json" gives each reason`] : []),
    ...(open && r.status !== 'running' ? [`${open} test(s) have no answer yet. Go on with: testingagent test-runs resume ${r.id}`] : [])].join('\n');
}
export const exitCodeOf = (r: Pick<TestRunView, 'result'>, timedOut = false) =>
  timedOut ? RUN_EXIT.waitTimedOut : r.result === 'passed' ? RUN_EXIT.passed : r.result === 'failed' ? RUN_EXIT.newSevereFindings : RUN_EXIT.blocked;

export function waitSeconds(value: string): number {
  const seconds = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(seconds * 1000) || seconds < 1) throw Error('--wait needs a positive whole number of seconds');
  return seconds;
}

/** Follows a run until it ends or is stopped. It outlives a coordinator restart of up to five minutes. */
async function follow(id: string, json: boolean, seconds?: number) {
  const seen = new Map<number, string>();
  const deadline = seconds === undefined ? Infinity : Date.now() + seconds * 1000;
  let latest: TestRunView | undefined, lastError: unknown;
  for (let lastAnswer = Date.now();;) {
    if (Date.now() < deadline) {
      try {
        latest = await adminApi('/test-runs/' + encodeURIComponent(id), undefined, undefined, Math.max(1, Math.min(20_000, deadline - Date.now())));
        lastAnswer = Date.now();
      } catch (e) {
        if (!(e instanceof TypeError || (e instanceof Error && e.name === 'TimeoutError')) || Date.now() - lastAnswer > 300_000) throw e;
        lastError = e;
      }
    }
    const r = latest;
    for (const i of r?.items ?? []) if (i.status !== 'pending' && i.status !== 'skipped' && seen.get(i.position) !== i.status) {
      seen.set(i.position, i.status);
      if (!json) console.log(itemLine(i));
    }
    const expired = Date.now() >= deadline;
    if (expired || (r && r.status !== 'running')) {
      if (!r) throw lastError ?? Error('The coordinator did not return the test run before the wait expired');
      const timedOut = r.status === 'running';
      if (json) show(timedOut ? {...r, waitTimedOut: true} : r);
      else console.log('\n' + formatRun(r) + (timedOut ? '\nWait expired. The run is still active.' : ''));
      process.exitCode = exitCodeOf(r, timedOut);
      return;
    }
    const remaining = deadline - Date.now();
    await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(2000, remaining > 100 ? remaining - 100 : remaining))));
  }
}
const report = async (r: TestRunView, o: {json?: boolean; wait?: boolean}) => {
  if (o.wait) return follow(r.id, !!o.json);
  if (o.json) return show(r);
  console.log(`Test run ${r.id} started. Follow it with: testingagent test-runs show ${r.id} --wait`);
};

/** The test types that run these requirements, with the input that keeps each type to them. */
export function requirementsOf(targets: any[], ids: string[]) {
  const types: string[] = [], input: Record<string, {only: string[]}> = {};
  for (const id of ids) {
    const found = targets.flatMap(t => t.scenarios ?? []).filter((s: any) => s.id === id);
    if (!found.length) throw Error(`The project has no requirement ${id}`);
    for (const {suite} of found) {
      if (!types.includes(suite)) types.push(suite);
      const only = (input[suite] ??= {only: []}).only;
      if (!only.includes(id)) only.push(id);
    }
  }
  return {types, input};
}

/** The one way a selection becomes a request for a plan or a run. */
export async function requestOf(project: string, types: string[], o: SelectionOptions): Promise<TestRunRequest> {
  let input = o.input ? JSON.parse(o.input) : {};
  if (o.requirement) {
    if (types.length || o.input) throw Error('--requirement chooses the test types and their input itself');
    ({types, input} = requirementsOf((await projectByName(project)).config.targets ?? [], list(o.requirement)));
  }
  const change = await changeOf(o), compare = compareOf(o, change);
  return {project, select: await selectionOf(types, o, change), input, ...(compare ? {compare} : {}), ...(o.except ? {except: list(o.except)} : {}), ...(o.env ? {environment: o.env} : {}), ...(o.target ? {target: o.target} : {})};
}
export async function runSelection(project: string, types: string[], o: SelectionOptions) {
  const request = await requestOf(project, types, o);
  if (o.dryRun || !o.json) {
    const plan: TestPlan = await adminApi('/test-runs/plan', request);
    if (o.dryRun && o.json) return show(plan);
    console.log(formatPlan(plan) + '\n');
    if (o.dryRun) return;
  }
  await report(await adminApi('/test-runs', request), o);
}

export function register(program: Command) {
  const runs = program.command('test-runs').description('Test runs started with "test": list, follow, stop and resume')
    .option('--project <name>').option('--json', 'Print JSON')
    .action(async o => {
      const rows = await adminApi('/test-runs' + (o.project ? `?project=${encodeURIComponent(o.project)}` : ''));
      if (o.json) return show(rows);
      console.log(rows.map((r: any) => `${r.id}  ${(r.result ?? r.status).padEnd(10)} ${r.project}, ${r.mode}, ${r.createdAt}  ${Object.entries(r.counts ?? {}).map(([s, n]) => `${n} ${s}`).join(', ')}`).join('\n') || 'No test runs yet');
    });
  runs.command('show').argument('<run>').option('--wait [seconds]', 'Follow until it ends or the wait expires', waitSeconds).option('--json', 'Print JSON').action(async (id, _o, command) => {
    const o = command.optsWithGlobals();
    if (o.wait) return follow(id, !!o.json, typeof o.wait === 'number' ? o.wait : undefined);
    const r = await adminApi('/test-runs/' + encodeURIComponent(id));
    if (o.json) show(r);
    else console.log(formatRun(r));
  });
  runs.command('findings').description('Read distinct findings and tests without an answer').argument('<run>').option('--json', 'Print JSON')
    .action(async (id, _o, command) => {
      const report: TestRunFindings = await adminApi(`/test-runs/${encodeURIComponent(id)}/findings`);
      if (command.optsWithGlobals().json) return show(report);
      console.log(`Test run ${report.runId} (${report.result ?? report.status}): ${report.findings.length} distinct finding(s), ${report.occurrences} occurrence(s)`);
      for (const f of report.findings) {
        console.log(`  ${f.severity} ${f.title} (${f.defectClass} at ${f.location})\n    Tests: ${f.testTypes.join(', ')}. Targets: ${f.targets.join(', ') || 'whole project'}. Jobs: ${f.jobIds.join(', ')}`);
        if (f.expected !== undefined) console.log('    Expected: ' + JSON.stringify(f.expected));
        if (f.actual !== undefined) console.log('    Actual: ' + JSON.stringify(f.actual));
        if (f.incident) console.log(`    Incident ${f.incident.id} (${f.incident.status}, ${f.incident.seenBeforeRun ? 'seen before this run' : 'first seen in this run'})`);
      }
      console.log(`Tests without a full answer (${report.unanswered.length}):`);
      for (const t of report.unanswered) console.log(`  ${t.testType}${place(t)} (${t.status}): ${t.reason}`);
    });
  runs.command('stop').description('Stop after cancelling the current job; "resume" goes on later').argument('<run>').option('--json', 'Print JSON')
    .action(async (id, _o, command) => {
      const r = await adminApi(`/test-runs/${encodeURIComponent(id)}/stop`, {});
      if (command.optsWithGlobals().json) show(r);
      else console.log(formatRun(r));
    });
  runs.command('resume').description('Go on with a stopped run, or repeat the tests that got no answer').argument('<run>').option('--wait').option('--json', 'Print JSON')
    .action(async (id, _o, command) => report(await adminApi(`/test-runs/${encodeURIComponent(id)}/resume`, {}), command.optsWithGlobals()));
}

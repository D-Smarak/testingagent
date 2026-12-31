import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {CommanderError, type Command} from 'commander';
import {adminApi, projectByName, server, show} from '../api.ts';
import {redactText, registerSecretValues} from '../../../worker/src/shared/redact.ts';
import {RUN_EXIT, findTestType, severitySchema, type TestPlan, type TestRunView} from '../../../contracts/src/index.ts';
import {judge, junitOfError, readBaseline, toJunit, toSarif, toSummary, type CiJob, type CiResult, type Severity} from '../ci-report.ts';
import {itemLine, requestOf, selectionOptions, hasSelection, type SelectionOptions} from './test-runs.ts';

type CiOptions = SelectionOptions & {projectFile?: string; maxMinutes: string; failOn: string; baseline?: string; out: string};
class UsageError extends Error {}
const userPath = (p: string) => path.resolve(process.env.TESTINGAGENT_CWD ?? '.', p);
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Sign-ins of the test accounts, by the names the project file uses. From the environment, because a command line is visible to others. */
export function accountsOf(text: string | undefined): [string, unknown][] {
  if (!text?.trim()) return [];
  let all: any;
  // The parser's own message quotes the text, which holds passwords.
  try { all = JSON.parse(text); } catch { throw new UsageError('TESTINGAGENT_CI_ACCOUNTS is not JSON'); }
  if (!all || typeof all !== 'object' || Array.isArray(all) || Object.values(all).some(v => !v || typeof v !== 'object')) throw new UsageError('TESTINGAGENT_CI_ACCOUNTS must be an object: {"bao:testingagent/targets/...": {"email": "...", "password": "..."}}');
  return Object.entries(all).map(([name, value]) => [name.replace(/^bao:/, ''), value]);
}

/** Waits until something listens at the address of the app. Only the connection is tried, no request is sent. */
export async function waitForApp(origin: string, waitMs = 30_000) {
  const {hostname, port, protocol} = new URL(origin);
  for (const end = Date.now() + waitMs; ; await pause(500)) {
    const open = await new Promise<boolean>(resolve => {
      const socket = net.connect({host: hostname.replace(/^\[|\]$/g, ''), port: Number(port) || (protocol === 'https:' ? 443 : 80), timeout: 3000});
      const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
      socket.once('connect', () => done(true)).once('error', () => done(false)).once('timeout', () => done(false));
    });
    if (open) return;
    if (Date.now() >= end) throw Error(`The app under test does not answer at ${origin}. Start it before the tests`);
  }
}

/** Follows the run to its end, to the time limit or to a stop request; the last two stop it and keep the answers it has. */
export async function followUntil(id: string, o: {until: number; interrupted: () => string | null; limitText: string; say: (line: string) => void; api?: typeof adminApi; everyMs?: number}) {
  const api = o.api ?? adminApi, seen = new Map<number, string>();
  for (let lastAnswer = Date.now();;) {
    const stopped = o.interrupted() ?? (Date.now() >= o.until ? o.limitText : null);
    if (stopped) {
      // It may have ended a moment ago; then there is nothing to stop and its answers count in full.
      const run: TestRunView = await api(`/test-runs/${id}/stop`, {}).catch(() => api('/test-runs/' + id));
      return {run, stopped: run.status === 'finished' ? null : stopped};
    }
    let run: TestRunView | undefined;
    try {
      run = await api('/test-runs/' + id);
      lastAnswer = Date.now();
    } catch (e) {
      if (Date.now() - lastAnswer > 120_000) throw e;
    }
    for (const i of run?.items ?? []) if (i.status !== 'pending' && i.status !== 'skipped' && seen.get(i.position) !== i.status) {
      seen.set(i.position, i.status);
      o.say(itemLine(i));
    }
    if (run && run.status !== 'running') return {run, stopped: run.status === 'finished' ? null : 'The run was stopped by someone else'};
    await pause(o.everyMs ?? 2000);
  }
}

/** Text by text, because redacting a finished JSON or XML file can break it. A fingerprint is a hash and must stay whole. */
export const redactResult = (r: CiResult): CiResult => JSON.parse(JSON.stringify(r), (key, v) => typeof v === 'string' && key !== 'fingerprint' ? redactText(v) : v);

export async function runCi(project: string, types: string[], o: CiOptions) {
  const out = userPath(o.out), say = (s: string) => { if (!o.json) console.log(redactText(s)); };
  const write = (name: string, text: string) => fs.writeFileSync(path.join(out, name), text);
  fs.mkdirSync(out, {recursive: true});
  // A result of an earlier run must not be taken for the one of this run.
  for (const name of ['junit.xml', 'results.sarif', 'summary.md']) fs.rmSync(path.join(out, name), {force: true});
  let interrupted: string | null = null;
  const onSignal = (signal: string) => { interrupted ??= `Stopped by ${signal}`; };
  process.on('SIGINT', onSignal).on('SIGTERM', onSignal);
  try {
    const minutes = Number(o.maxMinutes), failOn = severitySchema.safeParse(o.failOn).data as Severity | undefined;
    if (!(minutes > 0)) throw new UsageError('--max-minutes takes a number of minutes');
    if (!failOn) throw new UsageError(`--fail-on takes one of ${severitySchema.options.join(', ')}`);
    if (o.dryRun) throw new UsageError('ci has no --dry-run; use "testingagent test <project> --dry-run"');
    if (o.compare) throw new UsageError('ci takes --baseline instead of --compare');
    if (!hasSelection(types, o)) throw new UsageError('Choose what to test: test types by name, --group, --all, --failed, --next or --changed');
    const unknown = types.flatMap(t => t.split(',')).map(t => t.trim()).filter(t => t && !findTestType(t));
    if (unknown.length) throw new UsageError(`Unknown test type: ${unknown.join(', ')}`);
    const read = (file: string) => { try { return fs.readFileSync(userPath(file), 'utf8'); } catch (e) { throw new UsageError(`Cannot read ${file}: ${(e as NodeJS.ErrnoException).code}`); } };
    const baseline = o.baseline ? (text => { try { return readBaseline(text); } catch (e) { throw new UsageError((e as Error).message); } })(read(o.baseline)) : undefined;
    const accounts = accountsOf(process.env.TESTINGAGENT_CI_ACCOUNTS);
    registerSecretValues('ci', accounts.flatMap(([, v]) => Object.entries(v as object)).filter(([k, v]) => /pass|secret|token|pin|otp|key/i.test(k) && typeof v === 'string').map(([name, value]) => ({name, value})));
    // Programs started from here, such as git, get the variables that begin with TESTINGAGENT_.
    delete process.env.TESTINGAGENT_CI_ACCOUNTS;
    if (o.projectFile) {
      let manifest: any;
      try { manifest = JSON.parse(read(o.projectFile)); } catch (e) { throw e instanceof UsageError ? e : new UsageError(`${o.projectFile} is not JSON`); }
      if (manifest?.name !== project) throw new UsageError(`${o.projectFile} describes "${manifest?.name}", not "${project}"`);
      await adminApi('/projects', manifest);
    }
    for (const [name, value] of accounts) await adminApi('/secrets/' + name, value, 'PUT');

    // After the registration, because --requirement looks the project up.
    const request = await requestOf(project, types, o).catch(e => { throw new UsageError((e as Error).message); });
    // Without this a test of an app that is down goes on until the time limit and then names only the limit.
    const [plan, {config}]: [TestPlan, any] = await Promise.all([adminApi('/test-runs/plan', request), projectByName(project)]);
    const used = new Set(plan.items.filter(i => i.action === 'run').map(i => i.environment));
    for (const e of config.environments ?? []) if (e.kind === 'local' && used.has(e.name)) await waitForApp(e.origin);
    const until = Date.now() + minutes * 60_000;
    const {id}: TestRunView = await adminApi('/test-runs', request);
    say(`Test run ${id} started, at most ${minutes} minute(s)`);
    const {run, stopped} = await followUntil(id, {until, say, interrupted: () => interrupted, limitText: `Stopped at the time limit of ${minutes} minute(s)`});
    const jobs = new Map<string, CiJob>();
    for (const i of run.items) if (i.status === 'failed' && i.jobId) {
      const job = await adminApi('/jobs/' + i.jobId);
      jobs.set(i.jobId, {status: job.status, summary: job.result?.summary ?? null, truncated: job.result?.details?.matrix?.truncated === true, assertions: job.result?.assertions ?? []});
    }
    const result = redactResult(judge(run, jobs, {failOn, baseline, stopped})), summary = toSummary(result, failOn);
    write('junit.xml', toJunit(result));
    write('results.sarif', toSarif(result, {baseline: !!baseline, anchor: o.projectFile && !path.isAbsolute(o.projectFile) ? path.posix.normalize(o.projectFile) : undefined}));
    write('summary.md', summary);
    if (o.json) show({outcome: result.outcome, exitCode: result.exitCode, run: id, stopped, findings: result.tests.flatMap(t => t.findings), open: result.tests.filter(t => t.open).map(t => ({test: t.item.testType, target: t.item.targetId, why: t.open}))});
    else say('\n' + summary + `\nFiles: ${out}`);
    process.exitCode = result.exitCode;
  } catch (e) {
    const usage = e instanceof UsageError, raw = String((e as Error)?.message ?? e), message = redactText(raw === 'fetch failed' ? `The coordinator at ${server} does not answer` : raw);
    write('junit.xml', junitOfError(project, message));
    write('summary.md', `## TestingAgent on ${project}: ${usage ? 'Wrong use' : 'TestingAgent failed'}\n\n${message}\n`);
    console.error(o.json ? JSON.stringify({error: message}) : `${usage ? 'Wrong use' : 'TestingAgent failed'}: ${message}`);
    process.exitCode = usage ? RUN_EXIT.usage : RUN_EXIT.blocked;
  } finally {
    process.off('SIGINT', onSignal).off('SIGTERM', onSignal);
  }
}

export function register(program: Command) {
  const command = selectionOptions(program.command('ci')
    .description('Test in a CI pipeline: time limit, quality gate, JUnit and SARIF files. Exit code 0 passed, 1 bugs found, 2 TestingAgent failed or gave no complete answer, 4 wrong use')
    .argument('<project>').argument('[types...]', 'Test types, as in "test"'))
    .option('--env <name>', 'Environment').option('--target <id>', 'Only this target of the project').option('--input <json>', 'Input per test type, e.g. {"exploratory":{"useModel":false}}')
    .option('--project-file <path>', 'Register the project from this JSON file first')
    .option('--max-minutes <n>', 'Stop then and report what there is', '60')
    .option('--fail-on <severity>', 'The least severe finding that fails the check: P0, P1, P2 or P3', 'P3')
    .option('--baseline <sarif>', 'results.sarif of an earlier run: its findings are known and do not fail the check')
    .option('--out <folder>', 'Folder for junit.xml, results.sarif and summary.md', 'testingagent-results')
    .addHelpText('after', '\nSign-ins of test accounts come from the variable TESTINGAGENT_CI_ACCOUNTS: {"bao:<path in the project file>": {"email": "...", "password": "..."}}');
  // An unknown option would otherwise end with 1, which says "bugs found".
  command.exitOverride((e: CommanderError) => process.exit(e.exitCode ? RUN_EXIT.usage : 0));
  // The program's own handler ends with 1 as well, for example when the folder for the results cannot be written.
  command.action((project, types, o) => runCi(project, types, o).catch(e => {
    const message = redactText(String((e as Error)?.message ?? e));
    console.error(o.json ? JSON.stringify({error: message}) : 'TestingAgent failed: ' + message);
    process.exitCode = RUN_EXIT.blocked;
  }));
}

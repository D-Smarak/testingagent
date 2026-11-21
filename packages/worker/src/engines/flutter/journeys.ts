import fs from 'node:fs';
import path from 'node:path';
import type {Assertion} from '../../../../contracts/src/index.ts';
import {evidenceDir, logEvidence, run, under} from '../../runtime.ts';
import type {EngineContext} from '../types.ts';
import {flutterEnv, flutterExecutable, flutterTarget, stageFlutter} from './matrix.ts';

function prepareFvmFonts(checkout: string, flutter: string) {
  const relative = 'cache/artifacts/material_fonts';
  const source = path.join(path.dirname(flutter), relative);
  // Existing widget suites may load the installed SDK fonts through FVM's conventional relative path.
  if (!fs.existsSync(source)) return;
  const destination = path.join(checkout, '.fvm/flutter_sdk/bin', relative);
  fs.mkdirSync(destination, {recursive: true});
  for (const file of fs.readdirSync(source, {withFileTypes: true}))
    if (file.isFile() && /\.(ttf|otf)$/i.test(file.name))
      fs.copyFileSync(path.join(source, file.name), path.join(destination, file.name), fs.constants.COPYFILE_EXCL);
}

type Outcome = {path: string; completed: number; passed: number; failed: number; skipped: number; failures: {name: string; line?: number}[]};

export function widgetJourneyOutcomes(output: string, checkout: string, expected: string[]): Outcome[] {
  const results = new Map(expected.map(path => [path, {path, completed: 0, passed: 0, failed: 0, skipped: 0, failures: []} as Outcome]));
  const suites = new Map<number, Outcome>();
  const tests = new Map<number, {outcome: Outcome; name: string; line?: number}>();
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'suite' && typeof event.suite?.path === 'string') {
      const rel = path.relative(checkout, path.resolve(checkout, event.suite.path));
      const outcome = results.get(rel);
      if (outcome) suites.set(event.suite.id, outcome);
    }
    if (event.type === 'testStart') {
      const outcome = suites.get(event.test?.suiteID);
      if (outcome && typeof event.test.name === 'string' && !/^(?:loading |\((?:setUpAll|tearDownAll)\)$)/.test(event.test.name))
        tests.set(event.test.id, {outcome, name: event.test.name.slice(0, 160),
        line: Number.isSafeInteger(event.test.root_line) ? event.test.root_line : undefined});
    }
    if (event.type !== 'testDone' || event.hidden) continue;
    const test = tests.get(event.testID);
    if (!test) continue;
    tests.delete(event.testID);
    if (event.skipped) test.outcome.skipped++;
    else if (event.result === 'success') test.outcome.passed++, test.outcome.completed++;
    else if (['failure', 'error'].includes(event.result)) test.outcome.failed++, test.outcome.completed++,
      test.outcome.failures.push({name: test.name, line: test.line});
  }
  return [...results.values()];
}

/** Runs the target's reviewed committed widget tests in a single staged checkout and Flutter invocation. */
export async function flutterJourneys(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const dir = evidenceDir(job.id);
  const target = flutterTarget(job);
  const all = target.widgetJourneys ?? [];
  const selection: unknown = job.input?.journeys;
  if (selection !== undefined && (!Array.isArray(selection) || !selection.length ||
      selection.some(id => !all.some(j => j.id === id)))) throw Error('Unknown widget journey selection');
  const journeys = selection ? all.filter(j => (selection as string[]).includes(j.id)) : all;
  if (!journeys.length) return {status: 'blocked' as const, summary: 'No reviewed Flutter widget journeys configured', evidence: []};
  const files = [...new Set(journeys.flatMap(j => j.files))];
  const checkout = fs.mkdtempSync(path.join(dir, 'widget-checkout-'));
  try {
    const sourceCommit = await stageFlutter(job, target, checkout, signal);
    const missing = files.filter(file => !fs.existsSync(under(checkout, path.join(checkout, file))));
    if (missing.length) return {status: 'blocked' as const, summary: 'Reviewed journey paths were missing from the committed snapshot', evidence: [],
      details: {sourceCommit, missing}};
    const binary = flutterExecutable(target);
    prepareFvmFonts(checkout, binary);
    const started = performance.now();
    ctx.guard?.assertValid();
    const deps = await run(binary, ['pub', 'get', '--offline', '--enforce-lockfile'], {cwd: checkout, timeout: 120_000, signal, env: flutterEnv});
    if (deps.code !== 0) return {status: 'blocked' as const, summary: 'Flutter widget journey dependencies unavailable',
      evidence: [await logEvidence(dir, 'flutter-journeys-pub.log', deps.stdout + '\n' + deps.stderr)]};
    ctx.guard?.assertValid();
    const exercise = await run(binary, ['test', '--no-pub', '--machine', '--concurrency=1', ...files], {cwd: checkout, timeout: 360_000, signal, env: flutterEnv});
    const outcomes = widgetJourneyOutcomes(exercise.stdout, checkout, files);
    const terminal = exercise.stdout.split('\n').some(line => line.startsWith('{') && /"type"\s*:\s*"done"/.test(line));
    const assertions: Assertion[] = journeys.map(journey => {
      const matching = outcomes.filter(o => journey.files.includes(o.path));
      const failed = matching.some(o => o.failed);
      const incomplete = !terminal || matching.some(o => !o.completed || o.skipped);
      const status = failed ? 'failed' : incomplete ? 'blocked' : 'passed';
      return {probe: {surface: 'flutter', location: journey.id, deviceProfile: 'host-widget', defectClass: 'widget-journey'}, status,
        ...(failed ? {severity: 'P2', title: 'A reviewed widget test failed', evidenceRefs: ['widget-journey-results.json']} : {})};
    });
    const failed = outcomes.reduce((n, t) => n + t.failed, 0);
    const incomplete = assertions.some(a => a.status === 'blocked') || (exercise.code !== 0 && !failed);
    const total = outcomes.reduce((n, t) => n + t.completed, 0);
    const report = {sourceCommit, scope: 'host widget tests', durationMs: Math.round(performance.now() - started), exitCode: exercise.code, outcomes};
    return {status: incomplete ? 'blocked' as const : failed ? 'failed' as const : 'passed' as const,
      summary: `Flutter widget journeys: ${total} completed tests across ${files.length} files, ${failed} failed`,
      evidence: [await logEvidence(dir, 'widget-journey-results.json', JSON.stringify(report, null, 2)),
        await logEvidence(dir, 'flutter-journeys.log', exercise.stdout + '\n' + exercise.stderr)],
      details: report, assertions};
  } finally {
    fs.rmSync(checkout, {recursive: true, force: true});
  }
}

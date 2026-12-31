// Runs the QA test types against the bench shop (planted defects) and its clean twin, and scores each type.
//   bin/testingagent test-types bench [--types smoke,59] [--record]
// Every run is a normal job, so it also counts as the "planted" and "clean" proof of `testingagent test-types`.
// Result: .state/reports/ta-bench/types/<time>.json. Exit code 1 when a type is worse than fixtures/ta-bench-shop/baseline.json.
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {adminApi} from '../../packages/cli/src/api.ts';
import {root, state} from '../../packages/cli/src/paths.ts';
import {TEST_TYPES, findTestType, scoreBench, targetKindOf, type BenchJob, type BenchRow, type TestType} from '../../packages/contracts/src/index.ts';
import {compareWithBaseline, summarize, type BenchScore} from './types-score.ts';
import {fixture, prepareTypes, type BenchVariant} from './prepare-types.ts';

const {values: {serve, record, types}} = parseArgs({options: {
  serve: {type: 'boolean'}, record: {type: 'boolean'}, types: {type: 'string'},
}});
if (serve && (types !== undefined || record)) throw Error('--serve cannot be combined with --types or --record');
if (record && types !== undefined) throw Error('Only a run of all types can become the baseline');

/** More input than a type fixes, to keep a bench run repeatable: explore in the fixed order, without a model. Fewer random examples: the fixed odd values find the planted defect. */
const EXTRA_INPUT: Record<string, Record<string, unknown>> = {exploratory: {useModel: false}, 'api-fuzz': {maxExamples: 10},
  // The pictures of the last page job; few pages, because a model looks at each one.
  usability: {locations: ['/confirm', '/cart', '/help', '/orders'], maxImages: 8}};

async function serveShops() {
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  try {
    const bench = await prepareTypes(stop.signal);
    try {
      if (stop.signal.aborted) return;
      for (const {name, address} of bench.shops.values()) console.log(`${name} ${address}`);
      console.log('ready');
      await new Promise<void>(resolve => stop.signal.addEventListener('abort', () => resolve(), {once: true}));
    } finally {
      await bench.close();
    }
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  } finally {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  }
}

async function runBench() {
  const wanted: TestType[] = types?.split(',').map(ref => findTestType(ref) ?? (() => { throw Error('Unknown test type ' + ref); })()) ?? TEST_TYPES;
  const {planted, shops, close} = await prepareTypes();
  const FINAL = (s: string) => !['queued', 'running'].includes(s);
  // A job for an engine that no connected worker has would wait in the queue until the time limit.
  const engines: string[] = (await adminApi('/overview')).workers.filter((w: any) => !w.revoked && Date.now() - new Date(w.last_seen).getTime() < 120_000).flatMap((w: any) => w.capabilities?.engines ?? []);
  async function runJob(type: TestType, variant: BenchVariant): Promise<BenchJob> {
    const shop = shops.get(variant)!;
    if (!engines.includes(type.runner!.engine)) return {id: '', status: 'not started', summary: 'no connected worker has the engine ' + type.runner!.engine, assertions: []};
    await fetch(shop.address + '/__reset', {method: 'POST'});
    try {
      const kind = targetKindOf(type.runner!.engine);
      const target = kind === 'project' ? undefined : planted.targets.find(t => t.kind === kind)!.id;
      const {id} = await adminApi('/jobs', {projectId: shop.id, testType: type.key, environment: 'local', targetId: target, input: EXTRA_INPUT[type.key] ?? {}});
      for (const end = Date.now() + 40 * 60_000; Date.now() < end;) {
        const job = await adminApi('/jobs/' + id);
        if (FINAL(job.status)) return {id, status: job.status, summary: job.result?.summary ?? job.error ?? null, assertions: job.result?.assertions ?? []};
        await new Promise(r => setTimeout(r, 1000));
      }
      return {id, status: 'unfinished', summary: 'still running after 40 minutes', assertions: []};
    } catch (e) {
      return {id: '', status: 'not started', summary: String((e as Error).message).slice(0, 300), assertions: []};
    }
  }

  const rows: BenchRow[] = [];
  const started = Date.now();
  try {
    for (const type of wanted) {
      const jobs = type.runner ? {planted: await runJob(type, 'planted'), clean: await runJob(type, 'clean')} : {};
      const row = scoreBench(type, planted.bench.defects, jobs);
      rows.push(row);
      if (type.runner) console.log(`${String(type.id).padStart(2)} ${type.key.padEnd(22)} ${row.result.padEnd(11)} found ${row.found.join(', ') || '-'}; missed ${row.missed.join(', ') || '-'}; false alarms ${row.falseAlarms.length}`
        + (row.notes.length ? `\n     ${row.notes.join('; ').slice(0, 400)}` : '') + row.falseAlarms.slice(0, 5).map(f => `\n     false alarm: ${f.defectClass} at ${f.location} (${f.signature.slice(0, 100)})`).join(''));
    }
  } finally {
    await close();
  }

  const score: BenchScore = {at: new Date().toISOString(), minutes: Math.round((Date.now() - started) / 6000) / 10, summary: summarize(rows), rows};
  const out = path.join(state, 'reports/ta-bench/types');
  fs.mkdirSync(out, {recursive: true});
  const file = path.join(out, score.at.replace(/[:.]/g, '-') + '.json');
  fs.writeFileSync(file, JSON.stringify(score, null, 2) + '\n');
  const s = score.summary;
  console.log(`\nReport: ${file}`);
  console.log(`Types: ${s.pass} pass, ${s.incomplete} incomplete, ${s.cannotRun} cannot run yet. Defects: ${s.found} of ${s.planted} found, ${s.missed} missed. False alarms on the clean version: ${s.falseAlarms}. ${score.minutes} minutes.\n${path.relative(root, file)}`);

  const baselineFile = path.join(fixture, 'baseline.json');
  if (record) {
    // Job ids belong to one install; the report above keeps them.
    fs.writeFileSync(baselineFile, JSON.stringify({at: score.at, summary: s, rows: rows.map(({jobs: _jobs, ...r}) => r)}, null, 2) + '\n');
    console.log('Saved as the baseline: ' + path.relative(root, baselineFile));
  } else if (fs.existsSync(baselineFile)) {
    const worse = compareWithBaseline(rows, JSON.parse(fs.readFileSync(baselineFile, 'utf8')).rows);
    console.log(worse.length ? 'Worse than the baseline:\n  ' + worse.join('\n  ') : 'Nothing is worse than the baseline.');
    if (worse.length) process.exitCode = 1;
  }
}

if (serve) await serveShops();
else await runBench();

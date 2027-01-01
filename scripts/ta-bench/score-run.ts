// npx tsx scripts/ta-bench/score-run.ts <run id> [--reported <file>]
import fs from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {z} from 'zod';
import {adminApi, show} from '../../packages/cli/src/api.ts';
import {assertionSchema, type TestRunView} from '../../packages/contracts/src/index.ts';
import {plantedProject} from './prepare-types.ts';
import {scoreRun, type ScoringJob} from './run-score.ts';

const reportedSchema = z.array(z.object({
  title: z.string().refine(value => !!value.trim()),
  location: z.string().refine(value => !!value.trim()),
}));

try {
  const {positionals, values} = parseArgs({allowPositionals: true, options: {reported: {type: 'string'}}});
  if (positionals.length !== 1 || !positionals[0].trim()) throw Error('Usage: score-run.ts <run id> [--reported <file>]');
  const reported = values.reported === undefined
    ? undefined
    : reportedSchema.parse(JSON.parse(await fs.readFile(values.reported, 'utf8')));
  const project = plantedProject();
  const run: TestRunView = await adminApi('/test-runs/' + encodeURIComponent(positionals[0]));
  if (run.project !== project.name) throw Error(`Run ${run.id} belongs to ${run.project}. Expected ${project.name}.`);

  const ids = new Set(run.items.flatMap(item => item.jobId ? [item.jobId] : []));
  const jobs = new Map<string, ScoringJob>();
  for (const id of ids) {
    const job = await adminApi('/jobs/' + encodeURIComponent(id));
    jobs.set(id, {
      status: job.status,
      assertions: assertionSchema.array().parse(job.result?.assertions ?? []),
      truncated: job.result?.details?.matrix?.truncated === true,
    });
  }
  show({runId: run.id, status: run.status, ...scoreRun(project.bench.defects, run.items, jobs, reported)});
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

// Exercise reviewed recipes against the running loopback stack without leasing a worker or calling a model.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {projectV2Schema} from '../../packages/contracts/src/index.ts';
import {investigate} from '../../packages/worker/src/engines/investigate/index.ts';
import {flutterTest} from '../../packages/worker/src/engines/flutter/matrix.ts';
import {flutterJourneys} from '../../packages/worker/src/engines/flutter/journeys.ts';
import {apiContract} from '../../packages/worker/src/engines/api/contract.ts';
import {availableMemoryBytes} from '../../packages/worker/src/platform/memory.ts';

const project = projectV2Schema.parse(JSON.parse(fs.readFileSync('targets/nepolive/project.json', 'utf8')));
const config = project.environments.find(e => e.name === 'local')!;
const env = {name: config.name, kind: config.kind, config: {...config, accounts: {}}, safety: config.safety};
const out = path.resolve('.state/reports/phase-a/overnight', new Date().toISOString().replace(/[:.]/g, '-'));
fs.mkdirSync(out, {recursive: true, mode: 0o700});
const sourceHeads = Object.fromEntries(project.repos.map(repo => [
  repo.id, execFileSync('git', ['-C', path.resolve('../NepoLive', repo.path), 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(),
]));
fs.writeFileSync(path.join(out, 'source-heads.json'), JSON.stringify(sourceHeads, null, 2));
function persist(name: string, jobId: string, result: Awaited<ReturnType<typeof investigate>>, elapsedMs: number) {
  const evidence = result.evidence.map(item => {
    const dest = path.join(out, name, item.name);
    fs.mkdirSync(path.dirname(dest), {recursive: true, mode: 0o700});
    fs.copyFileSync(item.path!, dest, fs.constants.COPYFILE_EXCL);
    return {name: item.name, path: path.relative(out, dest), sha256: item.sha256, size: item.size};
  });
  fs.writeFileSync(path.join(out, name + '.json'), JSON.stringify({jobId, elapsedMs, ...result, evidence}, null, 2), {flag: 'wx'});
  console.log(name, result.status, result.summary, elapsedMs + ' ms');
}

console.log('Evidence directory', path.relative(process.cwd(), out));
if (process.argv[2] === 'flutter' || process.argv[2] === 'flutter-baseline' || process.argv[2] === 'widget-journeys') {
  if (availableMemoryBytes() < 7 * 1024 ** 3) throw Error('Require 7 GiB available to start the host Flutter matrix during the soak');
  const jobId = randomUUID();
  const started = performance.now();
  const mode = process.argv[2];
  if (mode === 'flutter-baseline') for (const target of project.targets)
    if (target.kind === 'flutter' && target.matrix) {
      target.screenRegistry = 'targets/nepolive/flutter/screens.json';
      target.matrix.harness = 'targets/nepolive/flutter/matrix.dart';
    }
  const result = await (mode === 'widget-journeys' ? flutterJourneys : flutterTest)({id: jobId, environment: env, project, input: {}});
  persist(mode, jobId, result, Math.round(performance.now() - started));
} else if (process.argv[2] === 'api') {
  const jobId = randomUUID();
  const started = performance.now();
  const result = await apiContract({id: jobId, environment: env, project, input: {}});
  persist('api-inventory', jobId, result, Math.round(performance.now() - started));
} else {
  const sql = `WITH p AS (SELECT projects.id AS pid,environments.id AS eid FROM projects JOIN environments ON environments.project_id=projects.id WHERE projects.name='nepolive' AND environments.name='local'),
      s(surface) AS (VALUES ('all'),('web'),('api'),('websocket'),('flutter'),('android'))
    SELECT jsonb_object_agg(surface,jsonb_build_object(
      'open',(SELECT count(*) FROM incidents i,p WHERE i.project_id=p.pid AND i.environment_id=p.eid AND i.status NOT IN ('resolved','dismissed') AND (s.surface='all' OR i.surface=s.surface)),
      'diagnosed',(SELECT count(*) FROM incidents i,p WHERE i.project_id=p.pid AND i.environment_id=p.eid AND i.status NOT IN ('resolved','dismissed') AND (s.surface='all' OR i.surface=s.surface) AND EXISTS (SELECT 1 FROM incident_diagnoses d WHERE d.incident_id=i.id AND d.status='grounded')),
      'visited',(SELECT count(DISTINCT (c.surface,c.location)) FROM screen_coverage c,p WHERE c.project_id=p.pid AND c.environment_id=p.eid AND c.visit_count>0 AND (s.surface='all' OR c.surface=s.surface))
    )) FROM s`;
  const investigationHistory = JSON.parse(execFileSync('podman', ['exec', 'testingagent-postgres-1', 'psql', '-U', 'testingagent', 'testingagent', '-XqAt', '-c', sql], {encoding: 'utf8'}));
  for (const recipe of project.investigations) {
    const jobId = randomUUID();
    const started = performance.now();
    const result = await investigate({id: jobId, environment: env, project, investigationHistory, input: {
      question: recipe.question, recipe: recipe.id, deterministicOnly: true,
    }});
    persist(recipe.id, jobId, result, Math.round(performance.now() - started));
  }
}

import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {state, workerConfig} from '../../packages/worker/src/config.ts';
import {findTool, parseDartMachine, parseTsc, staticAnalysis} from '../../packages/worker/src/engines/static/index.ts';

let base: string;
const ids: string[] = [];
before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-static-'));
  const repo = path.join(base, 'svc');
  fs.mkdirSync(path.join(repo, 'app'), {recursive: true});
  fs.writeFileSync(path.join(repo, 'manage.py'), 'import os\n');
  fs.writeFileSync(path.join(repo, 'app/views.py'), [
    'import os, sys, subprocess, pickle',
    'def run(cmd, blob, cursor, name):',
    '    subprocess.call(cmd, shell=True)',
    '    cursor.execute(f"SELECT * FROM users WHERE name = \'{name}\'")',
    '    return eval(cmd), pickle.loads(blob), undefined_name',
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET_KEY=must-never-be-read\n');
  const git = (...a: string[]) => spawnSync('git', ['-C', repo, ...a], {encoding: 'utf8'});
  git('init', '-q');
  git('add', 'manage.py', 'app/views.py');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'fixture');
  (workerConfig.workspaceRoots as any).itstatic = base;
});
after(() => {
  fs.rmSync(base, {recursive: true, force: true});
  for (const id of ids) fs.rmSync(path.join(state, 'spool', id), {recursive: true, force: true});
});

const job = (input: any = {}) => {
  const id = crypto.randomUUID();
  ids.push(id);
  return {id, input, project: {stackTags: ['python'], repos: [{id: 'svc', workspace: 'itstatic', path: 'svc'}], targets: []}};
};

test('static analysis runs semgrep, ruff and bandit on a private export and groups findings per rule', {skip: !findTool('semgrep') || !findTool('ruff') || !findTool('bandit') ? 'static tools not installed' : false}, async () => {
  const r: any = await staticAnalysis(job());
  assert.equal(r.status, 'failed', r.summary);
  const classes = r.assertions.filter((a: any) => a.status === 'failed').map((a: any) => a.probe.defectClass).sort();
  for (const expected of ['semgrep-python-subprocess-shell', 'semgrep-django-raw-sql-format', 'semgrep-python-eval-exec', 'semgrep-python-insecure-deserialization', 'ruff-f821', 'ruff-f401', 'bandit-b602'])
    assert.ok(classes.includes(expected), `${expected} missing from ${classes.join(',')}`);
  assert.ok(r.assertions.every((a: any) => a.probe.location.startsWith('svc:')));
  assert.deepEqual(r.details.runs.map((x: any) => `${x.tool}:${x.status}`).sort(), ['bandit:ran', 'ruff:ran', 'semgrep:ran']);
  const report = fs.readFileSync(r.evidence[0].path, 'utf8');
  assert.ok(!report.includes('must-never-be-read') && !report.includes('.env'), 'env files are never exported or scanned');
  assert.ok(!fs.readdirSync(path.dirname(r.evidence[0].path)).some(f => f.startsWith('export-')), 'private export removed');
  assert.equal(spawnSync('git', ['-C', path.join(base, 'svc'), 'status', '--porcelain'], {encoding: 'utf8'}).stdout.trim(), '?? .env', 'source repository untouched');
});

test('missing analyzers are reported as unavailable, never as a pass', async () => {
  const r: any = await staticAnalysis(job({tools: ['tsc']}));
  assert.equal(r.status, 'blocked');
});

test('dart machine output and tsc output parse into findings', () => {
  const dart = parseDartMachine('ERROR|COMPILE_TIME_ERROR|UNDEFINED_IDENTIFIER|/w/lib/a.dart|12|3|4|Undefined name x\nINFO|LINT|prefer_const|/w/lib/b.dart|1|1|1|x\nWARNING|STATIC_WARNING|DEAD_CODE|/w/lib/c.dart|5|1|1|Dead code', '/w');
  assert.deepEqual(dart.map(f => [f.rule, f.severity, f.file, f.line]), [['undefined_identifier', 'P2', 'lib/a.dart', 12], ['dead_code', 'P3', 'lib/c.dart', 5]]);
  assert.deepEqual(parseTsc("src/x.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.", '/w').map(f => [f.rule, f.file, f.line]), [['ts2322', 'src/x.ts', 3]]);
});

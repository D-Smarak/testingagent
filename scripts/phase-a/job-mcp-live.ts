// Live B7 exercise: the job-scoped MCP server over the real NepoLive repositories (read-only), the live
// schema snapshot, committed specs, correlated logs from the local containers and stack skills.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {Agent, fetch as undiciFetch} from 'undici';
import {db} from '../../apps/coordinator/src/db.ts';
import {workerConfig} from '../../packages/worker/src/config.ts';
import {state} from '../../packages/worker/src/runtime.ts';
import {captureCorrelatedLogs} from '../../packages/worker/src/shared/logs.ts';
import {skillsFor} from '../../packages/worker/src/shared/skills.ts';

const project = (await db.query("SELECT config FROM projects WHERE name='nepolive'")).rows[0].config;
const env = (await db.query("SELECT e.name,e.kind,e.config FROM environments e JOIN projects p ON p.id=e.project_id WHERE p.name='nepolive' AND e.name='local'")).rows[0];
const runId = process.argv[2] ?? (await db.query("SELECT j.id FROM jobs j JOIN projects p ON p.id=j.project_id WHERE p.name='nepolive' AND j.engine='api-authz' ORDER BY j.created_at DESC LIMIT 1")).rows[0].id;
await db.end();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-mcp-live-'));
const repoRoot = (id: string) => {
  const ref = project.repos.find((r: any) => r.id === id);
  return path.join(workerConfig.workspaceRoots[ref.workspace], ref.path);
};
const live = path.join(dir, 'live-schema.json');
const r = await undiciFetch(env.config.origin + '/api/schema/?format=json', {dispatcher: new Agent({connect: {rejectUnauthorized: false}})});
fs.writeFileSync(live, await r.text());
const api = project.targets.find((t: any) => t.kind === 'api');
const committed = api.committedSpecs.map((s: any) => ({label: 'committed:' + path.basename(s.path), file: path.join(repoRoot(s.repo), s.path)})).filter((s: any) => /\.json$/.test(s.file));
const logs = await captureCorrelatedLogs({config: env.config}, runId, dir, {since: '24h'});
const ctx = path.join(dir, 'context.json');
fs.writeFileSync(ctx, JSON.stringify({instructions: 'live check', writablePaths: [], stackTags: project.stackTags, invariants: project.invariants,
  skills: skillsFor(project.stackTags).map(s => ({name: s.name, summary: s.summary})),
  repos: ['nepolive-server', 'nepolive-admin', 'nepolive-flutter'].map(id => ({id, root: repoRoot(id)})),
  openapi: [{label: 'live', file: live}, ...committed], logs, incidents: []}));
const child = spawn(process.execPath, ['packages/integrations/src/job-mcp.mjs', ctx], {stdio: ['pipe', 'pipe', 'inherit']});
let out = '';
child.stdout.on('data', d => (out += d));
const calls = [
  {name: 'context', arguments: {}},
  {name: 'search_code', arguments: {query: 'item-history', repo: 'nepolive-server'}},
  {name: 'search_code', arguments: {query: 'virtualstore/item-history', repo: 'nepolive-admin'}},
  {name: 'lookup_openapi', arguments: {path: '/api/v1/usermanagement/virtualstore/item-history/', method: 'GET'}},
  {name: 'get_correlated_logs', arguments: {limit: 5}},
  {name: 'read_source', arguments: {repo: 'nepolive-server', file: '.env'}},
];
calls.forEach((c, i) => child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: c}) + '\n'));
child.stdin.end();
const code = await new Promise<number>(res => child.on('exit', c => res(c ?? -1)));
const replies = out.trim().split('\n').map(l => JSON.parse(l));
const report = {time: new Date().toISOString(), runId, exitCode: code, correlatedLogLines: logs?.lines ?? null,
  results: replies.map((rep, i) => ({tool: calls[i].name, args: calls[i].arguments, isError: !!rep.result?.isError, preview: String(rep.result?.content?.[0]?.text ?? '').slice(0, 700)}))};
fs.rmSync(dir, {recursive: true, force: true});
fs.mkdirSync(path.join(state, 'reports/phase-a/wave-2'), {recursive: true});
fs.writeFileSync(path.join(state, 'reports/phase-a/wave-2/job-mcp-live.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.results.map(r => ({tool: r.tool, isError: r.isError, lines: r.preview.split('\n').length})), null, 0), 'logs:', report.correlatedLogLines, 'exit', code);

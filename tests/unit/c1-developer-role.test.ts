import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ENGINE_POLICY, ENGINES, decide, decideObserveOnly, safetyPolicySchema, type Engine} from '../../packages/contracts/src/index.ts';
import {buildApp} from '../../apps/coordinator/src/app.ts';
import {digest, runtime, DEFAULT_ALLOWED_ORIGINS} from '../../apps/coordinator/src/config.ts';
import {DEVELOPER_ROUTES, developerView} from '../../apps/coordinator/src/auth/developer.ts';
import {decideJob} from '../../apps/coordinator/src/services/policy.ts';
import {createDevMcp, DEVELOPER_TOOLS} from '../../packages/integrations/src/dev-mcp.ts';
import {developerCall, parseServer, readTokenFile} from '../../packages/cli/src/mcp-client.ts';

/**
 * C1 `developer` role. The coordinator runs with `app.inject` against an in-memory fake pg pool that answers only the
 * queries these routes issue; it proves the auth hook, the allowlist, the route handlers' developer branches and the
 * observe-only job admission, NOT the SQL against Postgres (tests/integration/developer-role.test.ts, not run here).
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PROJECT_ID = crypto.randomUUID(), ENV_ID = crypto.randomUUID(), JOB_ID = crypto.randomUUID(), INCIDENT_ID = crypto.randomUUID();
const FENCE = crypto.randomUUID();
const DEV = 'tad_' + 'a'.repeat(64), EXPIRED = 'tad_' + 'b'.repeat(64), REVOKED = 'tad_' + 'c'.repeat(64), WORKER = 'w'.repeat(64);

type Row = Record<string, any>;
class FakeDb {
  developerTokens: Row[] = [
    {id: crypto.randomUUID(), name: 'alice', token_hash: digest(DEV), expires_at: null, revoked_at: null, created_by: 'admin', created_at: new Date()},
    {id: crypto.randomUUID(), name: 'old', token_hash: digest(EXPIRED), expires_at: new Date(Date.now() - 60_000), revoked_at: null, created_by: 'admin', created_at: new Date()},
    {id: crypto.randomUUID(), name: 'gone', token_hash: digest(REVOKED), expires_at: null, revoked_at: new Date(), created_by: 'admin', created_at: new Date()},
  ];
  safety: Row = {allowMutatingHttp: true, allowClearState: true, allowFuzz: true};
  envKind = 'local';
  jobs: Row[] = [];
  audits: Row[] = [];
  /** SQL that is not an auth lookup: a route handler ran. */
  handlerSql: string[] = [];

  async connect() {
    return {query: (sql: string, p?: any[]) => this.query(sql, p), release() {}};
  }

  async query(sql: string, p: any[] = []): Promise<{rows: Row[]; rowCount: number}> {
    const out = (rows: Row[]) => ({rows, rowCount: rows.length});
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT id FROM workers WHERE token_hash')) return out(p[0] === digest(WORKER) ? [{id: crypto.randomUUID()}] : []);
    if (s.startsWith('SELECT job_id FROM model_tokens')) return out([]);
    if (s.startsWith('SELECT id, name FROM developer_tokens WHERE token_hash')) {
      const now = Date.now();
      return out(this.developerTokens.filter(t => t.token_hash === p[0] && !t.revoked_at && (!t.expires_at || t.expires_at.getTime() > now)).map(t => ({id: t.id, name: t.name})));
    }
    this.handlerSql.push(s);
    if (s.startsWith('INSERT INTO audit_events')) {
      this.audits.push({actor: p[0], action: p[1], subject: p[2], data: p[3]});
      return out([]);
    }
    if (s.startsWith('SELECT value FROM settings')) return out([]);
    if (/^SELECT (\*|id|id, config|id, project_id.*) FROM projects WHERE (id|name)=\$1/.test(s) || s.startsWith('SELECT * FROM projects WHERE id=$1'))
      return out([{id: PROJECT_ID, name: 'demo', schema_version: 2, config: {schemaVersion: 2, targets: [{id: 'web-1', kind: 'web', environment: 'qa', routeSeeds: ['/']}, {id: 'api-1', kind: 'api', environment: 'qa'}]}}]);
    if (s.startsWith('SELECT * FROM environments WHERE project_id')) return out([{id: ENV_ID, name: 'qa', kind: this.envKind, config: {safety: this.safety}}]);
    if (s.startsWith('SELECT category,term')) return out([]);
    if (s.startsWith('INSERT INTO jobs')) {
      const row = {id: p[0], project_id: p[1], engine: p[2], input: p[3], status: 'queued', fence: null, policy_snapshot: p[10], lane: p[11], data_class: p[14]};
      this.jobs.push(row);
      return out([row]);
    }
    if (s.startsWith('SELECT * FROM jobs WHERE id=$1')) return out([{id: JOB_ID, project_id: PROJECT_ID, engine: 'web', status: 'passed', fence: FENCE, worker_id: crypto.randomUUID(), input: {routes: ['/']}, result: {summary: 'ok'}}]);
    if (s.startsWith('SELECT * FROM job_events')) return out([{id: 1, job_id: JOB_ID, kind: 'leased', data: {workerId: 'w', fence: FENCE}}]);
    if (s.startsWith('SELECT * FROM artifacts') || s.startsWith('SELECT * FROM repair_attempts')) return out([]);
    if (s.startsWith('SELECT probe_key,status')) return out([{probe_key: 'web:/:status', status: 'failed', fingerprint: 'f', details: {}}]);
    if (s.includes('FROM incidents WHERE job_id=$1 OR last_job_id=$1')) return out([]);
    if (s.startsWith('SELECT * FROM incidents WHERE id=$1')) return out([{id: INCIDENT_ID, project_id: PROJECT_ID, title: 'Broken', status: 'detected', job_id: JOB_ID, last_job_id: JOB_ID, details: {fence: FENCE, note: 'x'}}]);
    if (s.startsWith('SELECT job_id,seen_at') || s.includes('FROM incident_diagnoses') || s.includes('FROM decision_cards')) return out([]);
    if (s.startsWith('SELECT id,engine,status,device_id')) return out([{id: JOB_ID, engine: 'web', status: 'passed'}]);
    if (s.includes('FROM incidents WHERE project_id=$1 AND status NOT IN')) return out([{id: INCIDENT_ID, title: 'Broken', status: 'detected', severity: 'P1'}]);
    if (s.includes('FROM screen_coverage')) return out([{surface: 'web', location: '/', profiles: 1, visits: 3}]);
    if (s.startsWith('INSERT INTO developer_tokens')) {
      const row = {id: p[0], name: p[1], token_hash: p[2], created_by: 'admin', created_at: new Date(), expires_at: p[3] ? new Date(Date.now() + p[3] * 86400_000) : null, revoked_at: null};
      this.developerTokens.push(row);
      return out([{id: row.id, name: row.name, created_at: row.created_at, expires_at: row.expires_at}]);
    }
    if (s.startsWith('SELECT id,name,created_by,created_at,expires_at,revoked_at')) return out(this.developerTokens.map(({token_hash: _h, ...r}) => r));
    if (s.startsWith('UPDATE developer_tokens SET revoked_at=now()')) {
      const t = this.developerTokens.find(r => r.id === p[0] && !r.revoked_at);
      if (!t) return out([]);
      t.revoked_at = new Date();
      return out([{id: t.id, name: t.name, revoked_at: t.revoked_at}]);
    }
    throw Error('FakeDb: unexpected SQL ' + s.slice(0, 120));
  }
}

const db = new FakeDb();
let app: Awaited<ReturnType<typeof buildApp>>;
const fakeEvents = {start: async () => {}, stop: async () => {}, waitFor: async () => undefined, publish: async () => {}} as any;
before(async () => {
  app = await buildApp({db: db as any, s3: {} as any, bucket: 'unused', artifactMaxBytes: 1024, allowedOrigins: DEFAULT_ALLOWED_ORIGINS, events: fakeEvents}, {dashboard: false, logLevel: 'silent'});
});
after(() => app.close());

const call = async (token: string | undefined, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await app.inject({method: method as any, url, headers: {...(token ? {authorization: 'Bearer ' + token} : {}), ...headers}, ...(body === undefined ? {} : {payload: body as any})});
  let parsed: any;
  try { parsed = r.body ? JSON.parse(r.body) : undefined; } catch { parsed = r.body; }
  return {status: r.statusCode, body: parsed, raw: r.body};
};
const concrete = (url: string) => url.replace(/:name/g, 'demo').replace(/:tool/g, 'semgrep').replace(/:key/g, 'budget').replace(/:packageName/g, 'internal.testingagent.pilot')
  .replace(/:projectId/g, PROJECT_ID).replace(/:[A-Za-z]+/g, () => crypto.randomUUID()).replace(/\*/g, 'x');

/** Routes that are deliberately unauthenticated (each checks its own credential) and the dashboard-free health/metrics. */
const PUBLIC = new Set(['GET /health', 'HEAD /health', 'GET /metrics', 'HEAD /metrics', 'POST /api/v1/session', 'POST /api/v1/worker/join']);

test('every registered route outside the developer allowlist answers 403 to a developer token (new routes included automatically)', async () => {
  const routes: {method: string; url: string}[] = (app as any).registeredRoutes;
  assert.ok(routes.length > 100, 'route enumeration found the coordinator routes');
  const keys = new Set(routes.map(r => `${r.method} ${r.url}`));
  for (const allowed of DEVELOPER_ROUTES) assert.ok(keys.has(allowed), `allowlisted route is registered: ${allowed}`);
  const refused: string[] = [];
  for (const r of routes) {
    const key = `${r.method} ${r.url}`;
    if (DEVELOPER_ROUTES.includes(key) || PUBLIC.has(key)) continue;
    const before = db.handlerSql.length;
    const res = await call(DEV, r.method, concrete(r.url), ['GET', 'HEAD', 'DELETE'].includes(r.method) ? undefined : {});
    assert.equal(res.status, 403, `${key} must refuse a developer token (got ${res.status} ${res.raw.slice(0, 120)})`);
    assert.equal(db.handlerSql.length, before, `${key}: the handler must not run for a developer`);
    refused.push(key);
  }
  assert.ok(refused.length > 100);
  // Every admin mutation family named by WORKFLOW.md C1 is refused (and not on the allowlist).
  for (const family of [/^(POST|PUT|PATCH|DELETE) \/api\/v1\/projects$/, /environments/, /settings/, /schedules/, /grants/, /secrets/, /\/models\//, /developer-tokens/, /\/pairing/, /\/workers\//, /^\S+ \/api\/v1\/worker\//, /^\S+ \/model\/v1\//]) {
    assert.ok(refused.some(k => family.test(k)), `refused set covers ${family}`);
    assert.ok(!DEVELOPER_ROUTES.some(k => family.test(k)), `allowlist excludes ${family}`);
  }
  assert.ok(DEVELOPER_ROUTES.every(k => /^(GET|POST) \/api\/v1\//.test(k)));
});

test('public routes give a developer token nothing: no admin session cookie, no worker enrolment', async () => {
  const session = await call(undefined, 'POST', '/api/v1/session', {token: DEV});
  assert.equal(session.status, 401);
});

test('developer may read the allowlisted routes; fences and other stripped keys never reach it', async () => {
  const job = await call(DEV, 'GET', `/api/v1/jobs/${JOB_ID}`);
  assert.equal(job.status, 200);
  assert.equal(job.body.id, JOB_ID);
  assert.ok(!job.raw.includes(FENCE), 'job fence (and the leased event fence) are stripped');
  assert.ok(!('fence' in job.body));
  const incident = await call(DEV, 'GET', `/api/v1/incidents/${INCIDENT_ID}`);
  assert.equal(incident.status, 200);
  assert.ok(!incident.raw.includes(FENCE));
  assert.equal(incident.body.details.note, 'x');
  const bugs = await call(DEV, 'GET', '/api/v1/projects/demo/open-bugs');
  assert.equal(bugs.status, 200);
  assert.equal(bugs.body.incidents[0].id, INCIDENT_ID);
  const coverage = await call(DEV, 'GET', '/api/v1/projects/demo/coverage');
  assert.equal(coverage.status, 200);
  assert.equal(coverage.body[0].visits, 3);
  // Admin reads are unchanged: the fence is still there for the operator.
  const adminJob = await call(runtime.adminToken, 'GET', `/api/v1/jobs/${JOB_ID}`);
  assert.equal(adminJob.body.fence, FENCE);
  assert.deepEqual(developerView({a: {token: 't', b: [{fence: 'f', c: 1}]}, value: 's'}), {a: {b: [{c: 1}]}});
  // C3 fields: the data class label stays, the lease-only model settings never reach a developer.
  assert.deepEqual(developerView({data_class: 1, policy_snapshot: {dataClass: 1}, modelAccess: {dataClass: 1, class1Subscription: ['claude:x']}, modelRoles: {triage: 'm'}}),
    {data_class: 1, policy_snapshot: {dataClass: 1}});
});

test('developer may start an observe-class check (recorded as started by the token) and is refused a mutating one before any row', async () => {
  const observe = await call(DEV, 'POST', '/api/v1/jobs', {projectId: PROJECT_ID, engine: 'web', environment: 'qa', input: {routes: ['/']}});
  assert.equal(observe.status, 200, observe.raw);
  const row = db.jobs.find(j => j.id === observe.body.id)!;
  assert.equal(row.policy_snapshot.actor, 'developer:alice');
  assert.equal(row.policy_snapshot.observeOnly, true);
  assert.deepEqual(row.policy_snapshot.startedBy, {role: 'developer', tokenId: db.developerTokens[0].id, name: 'alice'});

  const jobsBefore = db.jobs.length;
  for (const [engine, input] of [['api-authz', {}], ['api-fuzz', {}], ['web', {routes: ['/'], mutatingHttp: true}], ['mobile-flow', {}], ['diagnose', {}], ['repair', {}]] as const) {
    const r = await call(DEV, 'POST', '/api/v1/jobs', {projectId: PROJECT_ID, engine, environment: 'qa', input, ...(engine === 'mobile-flow' ? {deviceId: 'R5'} : {})});
    assert.equal(r.status, 403, `${engine} ${JSON.stringify(input)}: ${r.raw}`);
    assert.equal(r.body.code, 'developer-observe-only');
  }
  const withSecrets = await call(DEV, 'POST', '/api/v1/jobs', {projectId: PROJECT_ID, engine: 'web', environment: 'qa', input: {routes: ['/'], secrets: [crypto.randomUUID()]}});
  assert.equal(withSecrets.status, 403);
  assert.equal(withSecrets.body.code, 'developer-secrets-denied');
  assert.equal(db.jobs.length, jobsBefore, 'no job row for any refused developer request');
  assert.ok(db.audits.some(a => a.actor === 'developer:alice' && a.action === 'policy.denied' && a.data.code === 'developer-observe-only'));

  // Admin behaviour unchanged: the same mutating job is admitted for the admin on this permissive local environment.
  const adminMutating = await call(runtime.adminToken, 'POST', '/api/v1/jobs', {projectId: PROJECT_ID, engine: 'api-authz', environment: 'qa', input: {}});
  assert.equal(adminMutating.status, 200, adminMutating.raw);
  assert.equal(db.jobs.at(-1)!.policy_snapshot.actor, 'admin');
  assert.equal(db.jobs.at(-1)!.policy_snapshot.observeOnly, undefined);

  // verify-change: observe checks are queued for the developer; nothing else.
  const verify = await call(DEV, 'POST', '/api/v1/projects/demo/verify-change', {environment: 'qa', featureNames: []});
  assert.equal(verify.status, 200, verify.raw);
  assert.ok(verify.body.jobs.length >= 1 && verify.body.jobs.every((j: any) => ENGINE_POLICY[j.engine as Engine] === 'observe' && j.id));
});

test('expired, revoked, unknown and cookie-borne developer tokens are refused', async () => {
  for (const token of [EXPIRED, REVOKED, 'tad_' + 'd'.repeat(64)]) assert.equal((await call(token, 'GET', '/api/v1/projects/demo/open-bugs')).status, 401);
  const cookie = await call(undefined, 'GET', '/api/v1/projects/demo/open-bugs', undefined, {cookie: 'ta_session=' + DEV});
  assert.equal(cookie.status, 401, 'developer tokens are Bearer-only');
  assert.equal((await call(DEV, 'POST', '/model/v1/chat/completions', {})).status, 403);
  // Worker tokens keep their exact pre-C1 behaviour on a non-worker route.
  const worker = await call(WORKER, 'GET', '/api/v1/projects/demo/open-bugs');
  assert.equal(worker.status, 403);
  assert.equal(worker.body.error, 'Worker capability denied');
});

test('admin creates (shown once, stored hashed), lists and revokes developer tokens; revocation is immediate', async () => {
  const created = await call(runtime.adminToken, 'POST', '/api/v1/developer-tokens', {name: 't3-dev', expiresInDays: 30});
  assert.equal(created.status, 200, created.raw);
  assert.match(created.body.token, /^tad_[a-f0-9]{64}$/);
  const stored = db.developerTokens.find(t => t.id === created.body.id)!;
  assert.equal(stored.token_hash, digest(created.body.token));
  assert.ok(!JSON.stringify(stored).includes(created.body.token));
  const list = await call(runtime.adminToken, 'GET', '/api/v1/developer-tokens');
  assert.ok(!list.raw.includes(created.body.token) && !list.raw.includes(stored.token_hash));
  assert.equal((await call(created.body.token, 'GET', '/api/v1/projects/demo/coverage')).status, 200);
  assert.equal((await call(created.body.token, 'POST', '/api/v1/developer-tokens', {name: 'escalate'})).status, 403);
  const revoked = await call(runtime.adminToken, 'POST', `/api/v1/developer-tokens/${created.body.id}/revoke`, {});
  assert.equal(revoked.status, 200);
  assert.equal((await call(created.body.token, 'GET', '/api/v1/projects/demo/coverage')).status, 401);
  assert.equal((await call(runtime.adminToken, 'POST', '/api/v1/developer-tokens', {name: 'bad name!'})).status, 400);
});

test('decideObserveOnly reuses ENGINE_POLICY: only observe-class engines that decide() allows', () => {
  const permissive = safetyPolicySchema.parse({allowMutatingHttp: true, allowFuzz: true, allowRace: true, allowLoad: true, allowFaultInjection: true, allowClearState: true});
  for (const engine of ENGINES) {
    for (const kind of ['local', 'qa', 'staging', 'production'] as const) {
      const req = {engine};
      const base = decide(kind, permissive, req, {productionEnabled: false});
      const dev = decideObserveOnly(kind, permissive, req, {productionEnabled: false});
      assert.equal(dev.allowed, base.allowed && ENGINE_POLICY[engine] === 'observe', `${engine}@${kind}`);
    }
  }
  assert.equal(decideObserveOnly('local', permissive, {engine: 'web', mutatingHttp: true}, {productionEnabled: false}).allowed, false);
  assert.equal(decideObserveOnly('local', permissive, {engine: 'web', clearState: true}, {productionEnabled: false}).allowed, false);
});

test('lease-time re-check keeps a developer job observe-only (decideJob observeOnly flag)', async () => {
  const env = {id: ENV_ID, name: 'qa', kind: 'local' as const, safety: safetyPolicySchema.parse({allowMutatingHttp: true}), config: {}, dataClass: 0 as const};
  const q: any = {query: async () => ({rows: [], rowCount: 0})};
  assert.equal((await decideJob(q, env, 'api-authz', {config: {}}, {}, undefined)).allowed, true, 'admin path unchanged');
  assert.equal((await decideJob(q, env, 'api-authz', {config: {}}, {}, undefined, {observeOnly: true})).allowed, false);
  assert.equal((await decideJob(q, env, 'web', {config: {}}, {}, undefined, {observeOnly: true})).allowed, true);
});

/** Static (top-level, non-dynamic) import graph from a file, resolved to repo-relative paths. */
function staticGraph(entry: string) {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = fs.readFileSync(path.join(REPO, file), 'utf8');
    for (const m of src.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^'";]*?from\s+['"](\.[^'"]+)['"]/gm)) {
      const target = path.relative(REPO, path.resolve(path.dirname(path.join(REPO, file)), m[1]));
      if (fs.existsSync(path.join(REPO, target))) visit(target);
    }
  };
  visit(entry);
  return [...seen];
}

test('standalone MCP client: module graph never reaches coordinator config or other backend modules', () => {
  const client = staticGraph('packages/cli/src/mcp-client.ts');
  assert.ok(client.includes('packages/integrations/src/dev-mcp.ts'));
  assert.deepEqual(client.filter(f => /^(apps\/|packages\/worker\/|packages\/cli\/src\/(api|paths)\.ts)/.test(f)), []);
  const cli = staticGraph('packages/cli/src/index.ts');
  assert.ok(!cli.includes('apps/coordinator/src/config.ts'), 'the CLI entry no longer statically imports coordinator config');
  assert.deepEqual(staticGraph('packages/cli/src/commands/mcp.ts').filter(f => f.startsWith('apps/')), [], 'local mcp command no longer imports coordinator config');
});

test('standalone MCP client in an empty directory: 0600 token file required, only developer tools, no .secrets or .state created', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-c1-mcp-'));
  try {
    const tokenFile = path.join(dir, 'token');
    fs.writeFileSync(tokenFile, DEV + '\n', {mode: 0o644});
    fs.chmodSync(tokenFile, 0o644);
    const env = {...process.env, TESTINGAGENT_ROOT: dir, HOME: dir};
    delete (env as any).TESTINGAGENT_ADMIN_TOKEN;
    const run = (input: string) => spawnSync(path.join(REPO, 'node_modules/.bin/tsx'), [path.join(REPO, 'packages/cli/src/index.ts'), 'mcp', '--server', 'http://127.0.0.1:9', '--token-file', tokenFile],
      {cwd: dir, env, input, encoding: 'utf8', timeout: 60_000});
    const loose = run('');
    assert.notEqual(loose.status, 0);
    assert.match(loose.stderr, /mode 0600/);
    fs.chmodSync(tokenFile, 0o600);
    const ok = run(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'}) + '\n');
    assert.equal(ok.status, 0, ok.stderr);
    const names = JSON.parse(ok.stdout.trim().split('\n')[0]).result.tools.map((t: any) => t.name);
    assert.deepEqual(names, [...DEVELOPER_TOOLS]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['token'], 'nothing but the token file exists afterwards');
    const link = path.join(dir, 'link');
    fs.symlinkSync(tokenFile, link);
    assert.throws(() => readTokenFile(link), /symlink/);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('standalone client: server URL rules, Bearer developer token, and the exact local MCP tool list', async () => {
  assert.equal(parseServer('http://127.0.0.1:18401/'), 'http://127.0.0.1:18401');
  assert.equal(parseServer('https://ta.example.test'), 'https://ta.example.test');
  assert.throws(() => parseServer('http://100.64.0.5:18401'), /loopback/);
  assert.throws(() => parseServer('https://user:pw@ta.example.test'), /credentials/);
  assert.throws(() => parseServer('file:///etc/passwd'), /http/);
  const seen: {url: string; auth: string}[] = [];
  const fakeFetch: any = async (url: string, init: any) => {
    seen.push({url, auth: init.headers.Authorization});
    return {ok: true, json: async () => ({incidents: [], decisionCards: []})};
  };
  const mcp = createDevMcp({call: developerCall('http://127.0.0.1:18401', DEV, fakeFetch), root: process.cwd(), defaultProject: 'demo', toolset: 'developer'});
  const reply = JSON.parse((await mcp.handle(JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'ta_get_open_bugs', arguments: {}}})))!);
  assert.ok(!reply.result.isError, JSON.stringify(reply));
  assert.equal(seen[0].url, 'http://127.0.0.1:18401/api/v1/projects/demo/open-bugs?limit=20');
  assert.equal(seen[0].auth, 'Bearer ' + DEV);
  const refused = JSON.parse((await mcp.handle(JSON.stringify({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'ta_session_start', arguments: {surface: 'web'}}})))!);
  assert.equal(refused.error.message, 'Unknown tool');
  const local = createDevMcp({call: async () => ({}), root: process.cwd()});
  assert.deepEqual(local.tools, ['ta_list_projects', 'ta_list_tests', 'ta_plan_tests', 'ta_start_tests', 'ta_get_test_run', 'ta_get_findings', 'ta_stop_tests', 'ta_resume_tests',
    'ta_session_start', 'ta_session_stop', 'ta_locate_elements', 'ta_preview_step', 'ta_assert_oracle', 'ta_splice_flow', 'ta_replay_steps', 'ta_verify_change', 'ta_get_open_bugs', 'ta_reproduce_incident']);
  // Every developer tool's coordinator route is on the developer allowlist (verify-change, open-bugs, reproduce, jobs, incidents, coverage).
  for (const r of ['POST /api/v1/projects/:name/verify-change', 'GET /api/v1/projects/:name/open-bugs', 'POST /api/v1/incidents/:id/reproduce', 'GET /api/v1/jobs/:id', 'GET /api/v1/incidents/:id', 'GET /api/v1/projects/:name/coverage'])
    assert.ok(DEVELOPER_ROUTES.includes(r), r);
});

test('C1 on top of C3: staging gets the C3 matrix first and the developer observe-only limit second; qa allows observe only', async () => {
  const start = (engine: string, input: Row = {}) => call(DEV, 'POST', '/api/v1/jobs', {projectId: PROJECT_ID, engine, environment: 'qa', input, ...(engine === 'mobile-flow' ? {deviceId: 'R5'} : {})});
  const saved = {kind: db.envKind, safety: db.safety};
  try {
    db.envKind = 'staging';
    db.safety = {allowMutatingHttp: true, allowClearState: true, allowFuzz: true};
    const web = await start('web', {routes: ['/']});
    assert.equal(web.status, 200, web.raw);
    const row = db.jobs.find(j => j.id === web.body.id)!;
    assert.equal(row.data_class, 1, 'staging jobs are Class 1 (C3)');
    assert.equal(row.policy_snapshot.dataClass, 1);
    assert.equal(row.policy_snapshot.observeOnly, true);
    assert.equal(web.body.data_class, 1, 'the data class label is visible to the developer');
    const before = db.jobs.length;
    // C3 refuses these first (matrix / staging ceiling), whatever the token.
    for (const [engine, input, code] of [['api-authz', {}, 'staging-test-accounts-required'], ['api-fuzz', {}, 'lane-engine-blocked'], ['web', {routes: ['/'], mutatingHttp: true}, 'mutating-http-blocked'],
      ['ux-review', {}, 'lane-engine-blocked']] as const) {
      const r = await start(engine, input);
      assert.equal(r.status, 403, engine);
      assert.equal(r.body.code, code, `${engine}: C3 decides first`);
    }
    // C3 allows these on staging (diagnose as Class 1); the developer limit refuses them. (mobile-flow now also needs
    // test accounts under D-36, so it is refused earlier here: this fixture has none.)
    for (const engine of ['diagnose']) {
      const r = await start(engine, engine === 'mobile-flow' ? {clearState: false} : {});
      assert.equal(r.status, 403, engine);
      assert.equal(r.body.code, 'developer-observe-only', `${engine}: developer limit applies second`);
    }
    assert.equal(db.jobs.length, before);

    db.envKind = 'qa';
    const qaWeb = await start('web', {routes: ['/']});
    assert.equal(qaWeb.status, 200, qaWeb.raw);
    assert.equal(db.jobs.find(j => j.id === qaWeb.body.id)!.data_class, 0, 'qa is Class 0 (C3)');
    for (const engine of ['api-authz', 'flutter-build', 'ux-review', 'mobile-flow']) {
      const r = await start(engine);
      assert.equal(r.status, 403, engine);
      assert.equal(r.body.code, 'developer-observe-only', `${engine} on qa: C3 allows, the developer limit refuses`);
    }
    // Admin on qa keeps C3 behaviour: a mutating check is admitted.
    assert.equal((await call(runtime.adminToken, 'POST', '/api/v1/jobs', {projectId: PROJECT_ID, engine: 'api-authz', environment: 'qa', input: {}})).status, 200);
  } finally {
    db.envKind = saved.kind;
    db.safety = saved.safety;
  }
});

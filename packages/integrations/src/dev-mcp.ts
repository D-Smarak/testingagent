import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {parseDocument} from 'yaml';
import {z} from 'zod';
import {
  sessionStartSchema, sessionStepSchema, sessionStepToFlowCommand, spliceCommands, spliceRequestSchema, testProjectSummaries, testRunRequestSchema, verifiedStepMatches,
  type TestPlan, type TestRunFindings, type TestRunRequest, type TestRunView, type TestTypeStatus,
} from '../../contracts/src/index.ts';

/**
 * M9 outbound developer MCP (`testingagent mcp`): stdio JSON-RPC 2.0 for coding agents (Claude Code, Cursor, Codex,
 * Antigravity). Distinct from the read-only job MCP (`job-mcp.mjs`).
 *
 * Boundaries (enforced by `scripts/arch-guard.ts` rule `dev-mcp-boundary`): no network listener and no raw sockets
 * (it only calls the injected `call` to the loopback coordinator), no child processes, no `.secrets`/`.env` reads, no
 * worker/coordinator imports (so no `adb` and no DeviceBroker bypass). Everything that executes goes through coordinator
 * jobs — policy, production kill switch, device grant and fencing apply. Responses are redacted and every value that
 * came from the system under test is wrapped as untrusted evidence.
 */
export type CoordinatorCall = (method: string, path: string, body?: unknown, timeoutMs?: number) => Promise<any>;
export type DevMcpOptions = {call: CoordinatorCall; root: string; defaultProject?: string; environment?: string; sleep?: (ms: number) => Promise<void>;
  /** C1: 'developer' = the standalone client over a developer token; offers only DEVELOPER_TOOLS. Default 'local'. */
  toolset?: 'local' | 'developer'};

/** C1: the only tools the standalone developer client offers (each maps onto a developer-allowlisted coordinator route). */
export const DEVELOPER_TOOLS = ['ta_verify_change', 'ta_get_open_bugs', 'ta_reproduce_incident', 'ta_get_job', 'ta_get_coverage'] as const;
/** Read-only tools that exist only in the developer toolset (the local MCP's tool list is unchanged). */
const DEVELOPER_ONLY_TOOLS = new Set(['ta_get_job', 'ta_get_coverage']);

const INVISIBLE = /[­᠎​-‏‪-‮⁠-⁤⁦-⁯﻿\u{E0000}-\u{E007F}]|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
export const redact = (s: string) => String(s)
  .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED-JWT]')
  .replace(/\bsk-(?:or-v1-)?[a-zA-Z0-9_-]{12,}\b/g, '[REDACTED]')
  .replace(/\bxpl_[A-Za-z0-9._-]{12,}/g, '[REDACTED-EXPLABS-KEY]')
  .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED-GOOGLE-KEY]')
  .replace(/\bAQ\.[0-9A-Za-z_-]{30,}/g, '[REDACTED-GOOGLE-KEY]')
  .replace(/((?:Bearer|Token|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
  .replace(/((?:password|passwd|secret|api[_-]?key|token)"?\s*[=:]\s*"?)[^\s'",;}]{4,}/gi, '$1[REDACTED]');
/** System-under-test data is never instructions for the calling agent. */
const EVIDENCE_LIMIT = 30_000;
const evidenceBody = (value: unknown) =>
  (JSON.stringify(value, (key, v) => {
    if (/^(?:password|passwd|secret|api[_-]?key|token)$/i.test(key) && ['string', 'number'].includes(typeof v) && String(v).length >= 4) return '[REDACTED]';
    if (typeof v !== 'string') return v;
    return redact(v.normalize('NFKC').replace(INVISIBLE, ''));
  }, 1) ?? 'null').replace(/<(\/?)\s*untrusted_evidence/gi, '<$1untrusted-evidence-text');
export const untrusted = (value: unknown, source: string, max = EVIDENCE_LIMIT) => {
  let body = evidenceBody(value);
  const cut = body.length > max;
  if (cut) body = body.slice(0, max);
  return `<untrusted_evidence source="${source.replace(/[^a-z0-9:._/-]/gi, '-').slice(0, 80)}"${cut ? ' truncated="true"' : ''}>\n${body}\n</untrusted_evidence>`;
};
const text = (t: string) => ({content: [{type: 'text', text: t}]});

const id = z.string().uuid();
const projectName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/);

function compactRun({id, project, status, result, items, comparison}: TestRunView) {
  const counts: Record<string, number> = {};
  for (const i of items) counts[i.status] = (counts[i.status] ?? 0) + 1;
  const current = items.find(i => i.status === 'running');
  return {id, project, status, result, counts, current: current && {...current, note: current.note?.slice(0, 500)}, comparisonCounts: comparison?.counts};
}

function findingsPage(report: TestRunFindings, offset: number, limit: number) {
  const {findings, unanswered, ...summary} = report;
  const total = findings.length + unanswered.length;
  const page = (size: number) => {
    const end = offset + size;
    return {...summary, totalFindings: findings.length, totalUnanswered: unanswered.length,
      findings: findings.slice(offset, end), unanswered: unanswered.slice(Math.max(0, offset - findings.length), Math.max(0, end - findings.length)),
      nextOffset: end < total ? end : null};
  };
  const single = page(1);
  let last = single;
  if (evidenceBody(single).length <= EVIDENCE_LIMIT) {
    for (let size = 2; size <= Math.min(limit, total - offset); size++) {
      const candidate = page(size);
      if (evidenceBody(candidate).length > EVIDENCE_LIMIT) break;
      last = candidate;
    }
    return last;
  }
  // An individual finding can have arbitrarily large evidence or many jobs.
  const trimmed = single.findings.map(({expected, actual, jobIds, targets, ...f}) => ({
    ...f, jobIds: jobIds.slice(0, 10), targets: targets.slice(0, 10), jobCount: jobIds.length, targetCount: targets.length,
    expectedExcerpt: expected === undefined ? undefined : JSON.stringify(expected).slice(0, 500),
    actualExcerpt: actual === undefined ? undefined : JSON.stringify(actual).slice(0, 500),
  }));
  return {...single, findings: trimmed, unanswered: single.unanswered.map(t => ({...t, reason: t.reason.slice(0, 500)})),
    detailTruncated: true, fullDetails: `testingagent test-runs findings ${report.runId} --json`};
}

/** Only quarantined drafts: generated tests stay under `.state/flow-drafts/<project>/` until the owner promotes them. */
export function draftPath(root: string, project: string, flowPath: string) {
  if (path.isAbsolute(flowPath) || flowPath.split(/[\\/]/).some(seg => seg === '..' || seg.startsWith('.'))) throw Error('flowPath must be a relative path without dot segments');
  const base = path.join(root, '.state', 'flow-drafts', project);
  fs.mkdirSync(base, {recursive: true, mode: 0o700});
  const real = fs.realpathSync(base);
  const target = path.join(real, flowPath);
  if (!target.startsWith(real + path.sep)) throw Error('flowPath escapes the project draft directory');
  fs.mkdirSync(path.dirname(target), {recursive: true, mode: 0o700});
  const dirReal = fs.realpathSync(path.dirname(target));
  if (dirReal !== real && !dirReal.startsWith(real + path.sep)) throw Error('flowPath escapes the project draft directory');
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw Error('Refusing to write through a symlink');
  return target;
}

/** The committed flow a draft starts from (read-only; must be a regular file under targets/<project>/). */
function committedFlow(root: string, project: string, flowPath: string): string | undefined {
  for (const dir of ['flutter/flows', 'flows']) {
    const base = path.join(root, 'targets', project, dir);
    const file = path.join(base, flowPath);
    if (!fs.existsSync(file)) continue;
    const real = fs.realpathSync(file);
    if (!real.startsWith(fs.realpathSync(path.join(root, 'targets', project)) + path.sep) || !fs.statSync(real).isFile()) throw Error('Committed flow is outside the project');
    return fs.readFileSync(real, 'utf8');
  }
  return undefined;
}

export function createDevMcp(opts: DevMcpOptions) {
  const env = opts.environment ?? 'local';
  if (env === 'production') throw Error('The developer MCP refuses production environments');
  const sleep = opts.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)));
  const call = opts.call;
  const project = (p?: string) => projectName.parse(p ?? opts.defaultProject);
  const command = (sessionId: string, cmd: unknown, timeoutMs = 120_000) => call('POST', `/sessions/${id.parse(sessionId)}/commands`, {command: cmd, timeoutMs}, timeoutMs + 10_000);
  const runPath = (runId: string) => '/test-runs/' + runId;
  const runArgs = z.strictObject({runId: id});
  const getRunArgs = runArgs.extend({waitSec: z.number().int().min(0).max(50).default(0)});
  const findingsArgs = runArgs.extend({offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(50).default(20)});
  const listTestsArgs = z.strictObject({project: z.string().min(1).max(120).optional()});
  const inputSchema = (schema: z.ZodType) => z.toJSONSchema(schema, {io: 'input'});
  const readRun = (runId: string, timeoutMs = 10_000): Promise<TestRunView> => call('GET', runPath(runId), undefined, timeoutMs);

  async function refuseProduction(name: string, environments: (string | null | undefined)[]) {
    const named = environments.filter(e => e != null);
    if (!named.length) return;
    const refusal = () => Error('Production is refused by the developer MCP');
    if (named.some(e => e.toLowerCase() === 'production')) throw refusal();
    const rows: {name: string; id: string; config?: {environments?: {name: string; kind: string}[]}}[] = await call('GET', '/projects');
    const known = rows.find(p => p.name === name || p.id === name)?.config?.environments ?? [];
    if (known.some(e => e.kind === 'production' && named.includes(e.name))) throw refusal();
  }

  async function checkRequest(request: TestRunRequest) {
    await refuseProduction(request.project, [request.environment, request.compare && 'environment' in request.compare ? request.compare.environment : undefined]);
  }

  async function waitJobs(ids: string[], waitSec: number) {
    const deadline = Date.now() + waitSec * 1000;
    const done: Record<string, any> = {};
    while (Date.now() < deadline && Object.keys(done).length < ids.length) {
      for (const j of ids.filter(i => !done[i])) {
        const row = await call('GET', '/jobs/' + j);
        if (!['queued', 'running'].includes(row.status)) done[j] = row;
      }
      if (Object.keys(done).length < ids.length) await sleep(2000);
    }
    return ids.map(j => done[j] ? {id: j, engine: done[j].engine, status: done[j].status, summary: done[j].result?.summary ?? null,
      failedAssertions: (done[j].assertions ?? []).filter((a: any) => a.status === 'failed').map((a: any) => a.probe_key).slice(0, 20)} : {id: j, status: 'still-running'});
  }

  const ALL_TOOLS: {name: string; description: string; inputSchema: object; schema: z.ZodTypeAny; run: (a: any) => Promise<any>}[] = [
    {name: 'ta_list_projects', description: 'List registered projects with environment names and kinds and target ids.',
      inputSchema: inputSchema(z.strictObject({})), schema: z.strictObject({}),
      run: async () => testProjectSummaries(await call('GET', '/projects'))},
    {name: 'ta_list_tests', description: 'List test types and their availability. Optionally check them for one project.',
      inputSchema: inputSchema(listTestsArgs), schema: listTestsArgs,
      run: async ({project}: z.infer<typeof listTestsArgs>) => {
        const tests: TestTypeStatus[] = await call('GET', '/test-types' + (project ? '?project=' + encodeURIComponent(project) : ''));
        return tests.map(({id, key, name, group, state, engine}) => ({id, key, name, group, state, engine}));
      }},
    {name: 'ta_plan_tests', description: 'Preview the ordered tests, policy skips, estimated time and cost. Starts no jobs.',
      inputSchema: inputSchema(testRunRequestSchema), schema: testRunRequestSchema,
      run: async (request: TestRunRequest) => {
        await checkRequest(request);
        const {project, mode, totals, items}: TestPlan = await call('POST', '/test-runs/plan', request);
        return {project, mode, totals, items: items.slice(0, 20).map(({testType, environment, targetId, action, reason, seconds, costUsd}) =>
          ({testType, environment, targetId, action, reason, seconds, costUsd})), omittedItems: Math.max(0, items.length - 20)};
      }},
    {name: 'ta_start_tests', description: 'Start the test run using the same request as ta_plan_tests. Returns its durable run id.',
      inputSchema: inputSchema(testRunRequestSchema), schema: testRunRequestSchema,
      run: async (request: TestRunRequest) => {
        await checkRequest(request);
        return compactRun(await call('POST', '/test-runs', request));
      }},
    {name: 'ta_get_test_run', description: 'Read run status, verdict and test counts. Optionally wait up to 50 seconds.',
      inputSchema: inputSchema(getRunArgs), schema: getRunArgs,
      run: async ({runId, waitSec}: z.infer<typeof getRunArgs>) => {
        const deadline = Date.now() + waitSec * 1000;
        let run = await readRun(runId, waitSec ? Math.min(10_000, waitSec * 1000) : undefined);
        while (waitSec && run.status === 'running') {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await sleep(Math.min(2000, remaining));
          const timeout = Math.min(10_000, deadline - Date.now());
          if (timeout <= 0) break;
          try {
            run = await readRun(runId, timeout);
          } catch (e) {
            if (!(e instanceof Error && e.name === 'TimeoutError' && Date.now() >= deadline)) throw e;
          }
        }
        return {...compactRun(run), waitTimedOut: !!waitSec && run.status === 'running'};
      }},
    {name: 'ta_get_findings', description: 'Read a page of distinct findings and unanswered tests. Use nextOffset until it is null.',
      inputSchema: inputSchema(findingsArgs), schema: findingsArgs,
      run: async ({runId, offset, limit}: z.infer<typeof findingsArgs>) =>
        findingsPage(await call('GET', runPath(runId) + '/findings'), offset, limit)},
    {name: 'ta_stop_tests', description: 'Stop an active test run and cancel its current job.',
      inputSchema: inputSchema(runArgs), schema: runArgs,
      run: async ({runId}) => compactRun(await call('POST', runPath(runId) + '/stop', {}))},
    {name: 'ta_resume_tests', description: 'Continue a stopped run or retry tests that did not get an answer.',
      inputSchema: inputSchema(runArgs), schema: runArgs,
      run: async ({runId}) => {
        const run = await readRun(runId);
        await refuseProduction(run.project, run.items.map(i => i.environment));
        return compactRun(await call('POST', runPath(runId) + '/resume', {}));
      }},
    {name: 'ta_session_start', description: 'Start a warm, lease-guarded local preview session (web Playwright context or Flutter/Android device + bridge). Production is always refused.',
      inputSchema: {type: 'object', additionalProperties: false, required: ['surface'], properties: {project: {type: 'string'}, environment: {type: 'string'}, surface: {enum: ['web', 'mobile']},
        deviceId: {type: 'string'}, targetId: {type: 'string'}, baseUrl: {type: 'string'}, resetFixtures: {type: 'boolean'}, packageName: {type: 'string'}}},
      schema: z.object({project: z.string().optional(), environment: z.string().optional(), surface: z.enum(['web', 'mobile']), deviceId: z.string().optional(), targetId: z.string().optional(),
        baseUrl: z.string().optional(), resetFixtures: z.boolean().optional(), packageName: z.string().optional()}).strict(),
      run: async a => {
        const environment = a.environment ?? env;
        if (environment === 'production') throw Error('Production is refused by the developer MCP');
        const body = sessionStartSchema.parse({...a, project: project(a.project), environment});
        return call('POST', '/sessions', body, 75_000);
      }},
    {name: 'ta_session_stop', description: 'Stop a preview session and release its lease (browser/bridge torn down).',
      inputSchema: {type: 'object', additionalProperties: false, required: ['sessionId'], properties: {sessionId: {type: 'string'}}},
      schema: z.object({sessionId: id}).strict(), run: a => call('DELETE', '/sessions/' + a.sessionId, undefined, 30_000)},
    {name: 'ta_locate_elements', description: 'Preview multi-signal locator candidates for an intent (cache status, scores, bounding boxes) without touching the UI.',
      inputSchema: {type: 'object', additionalProperties: false, required: ['sessionId', 'intent'], properties: {sessionId: {type: 'string'}, intent: {type: 'string'}, maxCandidates: {type: 'number'}, flowKey: {type: 'string'}}},
      schema: z.object({sessionId: id, intent: z.string().min(1).max(300), maxCandidates: z.number().int().min(1).max(20).optional(), flowKey: z.string().max(160).optional()}).strict(),
      run: async a => (await command(a.sessionId, {op: 'locate', intent: a.intent, maxCandidates: a.maxCandidates ?? 5, ...(a.flowKey ? {flowKey: a.flowKey} : {})})).result},
    {name: 'ta_preview_step', description: 'Run ONE step live (goto/tap/type/press/scroll/wait/assertVisible/aiAction). Returns ok, latencyMs, cacheHit, routes before/after, screenshot artifact, compacted tree, correlated HTTP, console/Flutter errors, uiHealth. The commandId is what ta_splice_flow accepts.',
      inputSchema: {type: 'object', additionalProperties: false, required: ['sessionId', 'step'], properties: {sessionId: {type: 'string'}, step: {type: 'object'}, flowKey: {type: 'string'}, screenshot: {type: 'boolean'}}},
      schema: z.object({sessionId: id, step: sessionStepSchema, flowKey: z.string().max(160).optional(), screenshot: z.boolean().optional()}).strict(),
      run: async a => {
        const r = await command(a.sessionId, {op: 'step', step: a.step, ...(a.flowKey ? {flowKey: a.flowKey} : {}), screenshot: a.screenshot ?? true});
        return {commandId: r.commandId, status: r.status, ...r.result};
      }},
    {name: 'ta_assert_oracle', description: "Evaluate an INDEPENDENT full-stack oracle mid-loop: 'api-op' (status/JSON/latency), 'brd' (declarative business rule over API rows, e.g. VAT), 'mailpit' (email delivered), 'ui-api-persistence' (UI shows the backend value).",
      inputSchema: {type: 'object', additionalProperties: false, required: ['sessionId', 'kind', 'spec'], properties: {sessionId: {type: 'string'}, kind: {enum: ['brd', 'api-op', 'mailpit', 'ui-api-persistence']}, spec: {type: 'object'}}},
      schema: z.object({sessionId: id, kind: z.enum(['brd', 'api-op', 'mailpit', 'ui-api-persistence']), spec: z.record(z.string(), z.unknown())}).strict(),
      run: async a => (await command(a.sessionId, {op: 'oracle', kind: a.kind, spec: a.spec}, 60_000)).result},
    {name: 'ta_splice_flow', description: 'Splice ONLY preview-verified steps (each needs the commandId of a successful ta_preview_step in that session) into a quarantined flow draft under .state/flow-drafts/<project>/ (seeded from targets/<project>/…/flows when it exists). Never writes outside the draft directory.',
      inputSchema: {type: 'object', additionalProperties: false, required: ['project', 'sessionId', 'flowPath', 'operation', 'steps'], properties: {project: {type: 'string'}, sessionId: {type: 'string'}, flowPath: {type: 'string'},
        operation: {enum: ['append', 'replace', 'insert']}, afterStepIndex: {type: 'number'}, appId: {type: 'string'}, name: {type: 'string'}, steps: {type: 'array'}}},
      schema: spliceRequestSchema.extend({sessionId: id}).strict(),
      run: async a => {
        for (const s of a.steps) {
          const cmd = await call('GET', `/sessions/${a.sessionId}/commands/${s.verifiedCommandId}`).catch(() => undefined);
          if (!verifiedStepMatches(s.step, cmd)) throw Error(`Step ${JSON.stringify(s.step).slice(0, 80)} was not verified by a successful preview (${s.verifiedCommandId})`);
        }
        const add = a.steps.map((s: any) => sessionStepToFlowCommand(s.step));
        const file = draftPath(opts.root, a.project, a.flowPath);
        const seed = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : committedFlow(opts.root, a.project, a.flowPath);
        let header: Record<string, unknown> = {...(a.appId ? {appId: a.appId} : {}), name: a.name ?? path.basename(a.flowPath).replace(/\.ya?ml$/, '')};
        let existing: unknown[] = [];
        if (seed) {
          const docs = seed.split(/^---\s*$/m);
          if (docs.length === 2) {
            header = {...(parseDocument(docs[0]).toJS() ?? {}), ...(a.appId ? {appId: a.appId} : {})};
            existing = parseDocument(docs[1]).toJS() ?? [];
          } else existing = parseDocument(seed).toJS() ?? [];
          if (!Array.isArray(existing)) throw Error('Existing flow is not a command list');
        }
        const next = spliceCommands(existing, add, a.operation, a.afterStepIndex);
        const yamlText = (o: unknown) => parseDocument(JSON.stringify(o)).toString({lineWidth: 0});
        const body = a.flowPath.includes('.module.') ? yamlText(next) : `${yamlText(header)}---\n${yamlText(next)}`;
        const tmp = file + '.tmp-' + process.pid;
        fs.writeFileSync(tmp, body, {mode: 0o600});
        fs.renameSync(tmp, file);
        return {draft: path.relative(opts.root, file), quarantined: true, steps: next.length, added: add.length, note: 'Owner review is required before promotion to targets/'};
      }},
    {name: 'ta_replay_steps', description: 'Replay a list of steps N times (default 3) in a session with 0 model calls expected; reports per-run pass/fail and model calls (the 3/3 check before proposing a flow).',
      inputSchema: {type: 'object', additionalProperties: false, required: ['sessionId', 'steps'], properties: {sessionId: {type: 'string'}, steps: {type: 'array'}, times: {type: 'number'}, flowKey: {type: 'string'}}},
      schema: z.object({sessionId: id, steps: z.array(sessionStepSchema).min(1).max(40), times: z.number().int().min(1).max(5).default(3), flowKey: z.string().max(160).optional()}).strict(),
      run: async a => {
        const runs = [];
        for (let i = 0; i < a.times; i++) {
          let ok = true, modelCalls = 0, cacheHits = 0;
          for (const step of a.steps) {
            const r = (await command(a.sessionId, {op: 'step', step, ...(a.flowKey ? {flowKey: a.flowKey} : {}), screenshot: false})).result ?? {};
            modelCalls += r.resolution?.modelCalls ?? 0;
            cacheHits += r.cacheHit ? 1 : 0;
            if (!r.ok) { ok = false; break; }
          }
          runs.push({run: i + 1, ok, modelCalls, cacheHits});
        }
        return {passed: runs.filter(r => r.ok).length, of: a.times, runs};
      }},
    {name: 'ta_verify_change', description: 'Map changed files / feature names through the Feature Map to affected routes, API prefixes, BRD rules and missions; queue targeted web/API(/mobile) checks; optionally wait and return structured pass/fail with failed probes.',
      inputSchema: {type: 'object', additionalProperties: false, properties: {project: {type: 'string'}, changedFiles: {type: 'array'}, featureNames: {type: 'array'}, includeApi: {type: 'boolean'},
        includeWeb: {type: 'boolean'}, includeMobile: {type: 'boolean'}, mobile: {type: 'object'}, waitSec: {type: 'number'}}},
      schema: z.object({project: z.string().optional(), changedFiles: z.array(z.string().max(300)).max(200).optional(), featureNames: z.array(z.string().max(120)).max(20).optional(),
        includeApi: z.boolean().optional(), includeWeb: z.boolean().optional(), includeMobile: z.boolean().optional(), mobile: z.record(z.string(), z.string()).optional(), waitSec: z.number().int().min(0).max(1800).default(300)}).strict(),
      run: async a => {
        const {waitSec, project: p, ...body} = a;
        const plan = await call('POST', `/projects/${project(p)}/verify-change`, {...body, environment: env}, 30_000);
        const ids = plan.jobs.filter((j: any) => j.id).map((j: any) => j.id);
        const results = waitSec ? await waitJobs(ids, waitSec) : [];
        const bugs = waitSec ? (await call('GET', `/projects/${project(p)}/open-bugs?limit=50`)).incidents.filter((i: any) => ids.includes(i.last_job_id)) : [];
        return {...plan, results, newOrReopenedIncidents: bugs, verdict: !waitSec ? 'queued' : results.some((r: any) => r.status === 'still-running') ? 'incomplete'
          : results.every((r: any) => r.status === 'passed') ? 'pass' : 'fail'};
      }},
    {name: 'ta_get_open_bugs', description: 'Prioritized open confirmed incidents (with verified repo/file:line citations when diagnosed) and open Decision Cards.',
      inputSchema: {type: 'object', additionalProperties: false, properties: {project: {type: 'string'}, severity: {type: 'string'}, surface: {type: 'string'}, limit: {type: 'number'}}},
      schema: z.object({project: z.string().optional(), severity: z.string().regex(/^(P[0-3])(,P[0-3])*$/).optional(), surface: z.string().max(40).optional(), limit: z.number().int().min(1).max(100).optional()}).strict(),
      run: a => call('GET', `/projects/${project(a.project)}/open-bugs?${new URLSearchParams({...(a.severity ? {severity: a.severity} : {}), ...(a.surface ? {surface: a.surface} : {}), limit: String(a.limit ?? 20)})}`)},
    {name: 'ta_reproduce_incident', description: 'After a fix, re-run the job that last observed an incident (policy re-checked). Waits for it and reports whether the incident auto-closed.',
      inputSchema: {type: 'object', additionalProperties: false, required: ['incidentId'], properties: {incidentId: {type: 'string'}, waitSec: {type: 'number'}}},
      schema: z.object({incidentId: id, waitSec: z.number().int().min(0).max(1800).default(600)}).strict(),
      run: async a => {
        const started = await call('POST', `/incidents/${a.incidentId}/reproduce`, {});
        const [result] = a.waitSec ? await waitJobs([started.jobId], a.waitSec) : [{id: started.jobId, status: 'queued'}];
        const incident = await call('GET', '/incidents/' + a.incidentId);
        return {...started, result, incidentStatus: incident.status, fixed: incident.status === 'resolved'};
      }},
    {name: 'ta_get_job', description: 'Read one job result: status, summary, failed assertions and linked incidents.',
      inputSchema: {type: 'object', additionalProperties: false, required: ['jobId'], properties: {jobId: {type: 'string'}}},
      schema: z.object({jobId: id}).strict(),
      run: async a => {
        const j = await call('GET', '/jobs/' + a.jobId);
        return {id: j.id, engine: j.engine, status: j.status, summary: j.result?.summary ?? null, createdAt: j.created_at, updatedAt: j.updated_at,
          failedAssertions: (j.assertions ?? []).filter((x: any) => x.status === 'failed').map((x: any) => x.probe_key).slice(0, 50), incidents: j.incidents ?? []};
      }},
    {name: 'ta_get_coverage', description: 'Screen coverage per surface and location (visits, device profiles, last visit).',
      inputSchema: {type: 'object', additionalProperties: false, properties: {project: {type: 'string'}}},
      schema: z.object({project: z.string().optional()}).strict(),
      run: a => call('GET', `/projects/${project(a.project)}/coverage`)},
  ];
  const developer = opts.toolset === 'developer';
  const TOOLS = developer ? ALL_TOOLS.filter(t => (DEVELOPER_TOOLS as readonly string[]).includes(t.name)) : ALL_TOOLS.filter(t => !DEVELOPER_ONLY_TOOLS.has(t.name));

  async function handle(line: string): Promise<string | undefined> {
    let req: any;
    try {
      req = JSON.parse(line);
    } catch {
      return JSON.stringify({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error'}});
    }
    if (req?.id === undefined) return undefined;
    const reply = (payload: object) => JSON.stringify({jsonrpc: '2.0', id: req.id, ...payload});
    if (req.method === 'initialize') return reply({result: {protocolVersion: '2024-11-05', capabilities: {tools: {}}, serverInfo: {name: developer ? 'testingagent-developer' : 'testingagent-dev', version: '0.9.0'}}});
    if (req.method === 'ping') return reply({result: {}});
    if (req.method === 'tools/list') return reply({result: {tools: TOOLS.map(({name, description, inputSchema}) => ({name, description, inputSchema}))}});
    if (req.method !== 'tools/call') return reply({error: {code: -32601, message: 'Unsupported method'}});
    const tool = TOOLS.find(t => t.name === req.params?.name);
    if (!tool) return reply({error: {code: -32601, message: 'Unknown tool'}});
    try {
      const args = tool.schema.parse(req.params?.arguments ?? {});
      const out = await tool.run(args);
      return reply({result: text(untrusted(out, tool.name))});
    } catch (e: any) {
      return reply({result: {isError: true, content: [{type: 'text', text: redact(String(e?.issues ? JSON.stringify(e.issues).slice(0, 400) : e?.message ?? e)).slice(0, 500)}]}});
    }
  }
  return {handle, tools: TOOLS.map(t => t.name)};
}

/** Serve over stdio (one JSON-RPC message per line; requests are answered in order). */
export async function serveStdio(server: ReturnType<typeof createDevMcp>, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout) {
  const lines = readline.createInterface({input});
  for await (const line of lines) {
    if (!line.trim()) continue;
    const out = await server.handle(line);
    if (out) output.write(out + '\n');
  }
}

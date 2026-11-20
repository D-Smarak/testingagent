import fs from 'node:fs';
import path from 'node:path';
import {createAgentSession, ModelRuntime, SessionManager, DefaultResourceLoader, createMcpExtension, type ToolDefinition} from '@earendil-works/pi-coding-agent';
import {Type, InMemoryCredentialStore} from '@earendil-works/pi-ai';
import {root} from '../config.ts';
import {credentials, evidenceDir, logEvidence} from '../runtime.ts';
import {allowedFile} from './paths.ts';
import {UNTRUSTED_RULE} from '../shared/untrusted.ts';
import {skillsFor} from '../shared/skills.ts';

const SYSTEM_PROMPT =
  'You are the TestingAgent source repair agent. Repair only the allowed source files using the provided tools. Preserve behavior outside the failing requirement. Never modify tests, acceptance criteria, configuration, credentials, or repository metadata. Do not add network calls, URLs or shell execution. Do not claim test success; independent execution follows your changes. ' +
  UNTRUSTED_RULE;

/** Run a bounded Pi session (≤8 turns, 4 min) whose only write path is replace_source within writable paths. */
/** Read-only, job-scoped inputs exposed through the project-owned MCP server (no network, no secrets). */
export type PiContextExtras = {
  repos?: {id: string; root: string}[];
  openapi?: {label: string; file: string}[];
  logs?: {file: string; runId: string};
  incidents?: unknown[];
};
const MCP_TOOLS = ['context', 'search_code', 'read_source', 'lookup_openapi', 'get_correlated_logs', 'get_incident_history'].map(t => 'mcp__job__' + t);

export async function runPi(worktree: string, writable: string[], prompt: string, model: string, token: string, job: any, signal?: AbortSignal, extras: PiContextExtras = {}) {
  const dir = evidenceDir(job.id);
  const agentDir = path.join(dir, 'pi-agent');
  fs.mkdirSync(agentDir, {recursive: true, mode: 0o700});
  const runtime = await ModelRuntime.create({credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false});
  runtime.registerProvider('testingagent', {
    name: 'TestingAgent metered OpenRouter',
    baseUrl: credentials().server + '/model/v1',
    apiKey: token,
    api: 'openai-completions',
    models: [{id: model, name: model, api: 'openai-completions', input: ['text'], reasoning: false, contextWindow: 32768, maxTokens: 4096, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}}],
  });
  const selected = runtime.getModels('testingagent').find(m => m.id === model);
  if (!selected) throw Error('Pi provider registration failed');
  const result = (text: string) => ({content: [{type: 'text' as const, text}], details: {}});
  const customTools: ToolDefinition[] = [
    {
      name: 'read_source', label: 'Read permitted source', description: 'Read one source file from the explicitly allowed paths.',
      parameters: Type.Object({path: Type.String()}),
      execute: async (_id, args: any) => {
        const text = fs.readFileSync(allowedFile(worktree, args.path, writable), 'utf8');
        if (text.length > 100000) throw Error('Source file too large');
        return result(text);
      },
    },
    {
      name: 'replace_source', label: 'Replace permitted source', description: 'Replace a permitted source file with its complete corrected contents. Existing acceptance tests cannot be edited.',
      parameters: Type.Object({path: Type.String(), content: Type.String()}),
      execute: async (_id, args: any) => {
        const p = allowedFile(worktree, args.path, writable);
        if (args.content.length > 100000) throw Error('Source file too large');
        fs.writeFileSync(p, args.content);
        return result('Updated ' + args.path);
      },
    },
  ];
  const contextPath = path.join(agentDir, 'context.json');
  const skills = skillsFor(job.project?.stackTags ?? []).map(k => ({name: k.name, summary: k.summary, text: k.text}));
  fs.writeFileSync(contextPath, JSON.stringify({
    instructions: prompt, writablePaths: writable, stackTags: job.project?.stackTags ?? [], invariants: job.project?.invariants ?? [], skills,
    repos: [{id: 'worktree', root: worktree}, ...(extras.repos ?? [])], openapi: extras.openapi ?? [], logs: extras.logs, incidents: extras.incidents ?? job.incidentHistory ?? [],
  }));
  const mcp = createMcpExtension({loadConfig: () => ({errors: [], servers: [{name: 'job', source: contextPath, scope: 'extension', config: {command: process.execPath, args: [path.join(root, 'packages/integrations/src/job-mcp.mjs'), contextPath], exposure: 'direct', timeout: 10}}]})});
  const loader = new DefaultResourceLoader({cwd: worktree, agentDir, noExtensions: true, extensionFactories: [mcp], noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true, systemPrompt: SYSTEM_PROMPT});
  await loader.reload();
  const {session} = await createAgentSession({cwd: worktree, agentDir, modelRuntime: runtime, model: selected, thinkingLevel: 'off', tools: ['read_source', 'replace_source', ...MCP_TOOLS], customTools, resourceLoader: loader, sessionManager: SessionManager.inMemory()});
  await session.bindExtensions({});
  const events: any[] = [];
  let turns = 0;
  const unsub = session.subscribe((event: any) => {
    if (event.type === 'tool_execution_start') events.push({type: event.type, toolName: event.toolName, path: event.args?.path, time: new Date().toISOString()});
    if (event.type === 'tool_execution_end') events.push({type: event.type, toolName: event.toolName, isError: event.isError});
    if (event.type === 'turn_end' && ++turns >= 8) void session.abort();
  });
  const abort = () => void session.abort();
  signal?.addEventListener('abort', abort, {once: true});
  const timer = setTimeout(abort, 240000);
  try {
    await session.prompt('Read the mcp__job__context tool for the job requirements, then perform the repair.\n' + prompt, {expandPromptTemplates: false});
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    unsub();
    // Explicit shutdown so the MCP child cannot keep the worker alive (Phase 1 finding).
    await session.extensionRunner.emit({type: 'session_shutdown', reason: 'quit'});
    session.dispose();
  }
  return logEvidence(dir, 'pi-tool-events.json', JSON.stringify({model, turns, events}, null, 2));
}

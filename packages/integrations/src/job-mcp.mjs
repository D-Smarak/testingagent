// Project-owned, job-scoped MCP surface (stdio). No credentials, no network, no arbitrary filesystem access:
// every tool reads only inputs the worker resolved into this job's context file before the session started.
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

const context = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const owner = process.ppid;
setInterval(() => { if (process.ppid !== owner) process.exit(0); }, 1000).unref();

const FORBIDDEN = /(^|\/)(\.env[^/]*|\.secrets|\.git|node_modules|build|\.dart_tool|__pycache__|\.venv[^/]*)(\/|$)|\.(pem|key|jks|keystore|p12|p8|pfx)$|(^|\/)(google-services\.json|GoogleService-Info\.plist|key\.properties|local\.properties|keystore\.properties)$/i;
const INVISIBLE = /[­᠎​-‏‪-‮⁠-⁤⁦-⁯﻿\u{E0000}-\u{E007F}]|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
const redact = s => String(s)
  .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED-JWT]')
  .replace(/\bsk-(?:or-v1-)?[a-zA-Z0-9_-]{12,}\b/g, '[REDACTED]')
  .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED-GOOGLE-KEY]')
  .replace(/\bAQ\.[0-9A-Za-z_-]{30,}/g, '[REDACTED-GOOGLE-KEY]')
  .replace(/((?:Bearer|Token|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
  .replace(/((?:password|passwd|secret|api[_-]?key|token)\s*[=:]\s*)['"]?[^\s'",;]{4,}/gi, '$1[REDACTED]')
  .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED-EMAIL]');
/** Everything returned from the target is data inside an explicit envelope (see shared/untrusted.ts). */
const untrusted = (text, source, max = 20000) => {
  let body = redact(String(text).normalize('NFKC').replace(INVISIBLE, '')).replace(/<(\/?)\s*untrusted_evidence/gi, '<$1untrusted-evidence-text');
  const cut = body.length > max;
  if (cut) body = body.slice(0, max);
  return `<untrusted_evidence source="${String(source).replace(/[^a-z0-9:._/-]/gi, '-').slice(0, 80)}"${cut ? ' truncated="true"' : ''}>\n${body}\n</untrusted_evidence>`;
};
const text = t => ({content: [{type: 'text', text: t}]});

const repos = (context.repos ?? []).filter(r => r && typeof r.id === 'string' && typeof r.root === 'string' && fs.existsSync(r.root));
function insideRepo(root, rel) {
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..') || FORBIDDEN.test(rel)) throw Error('Path not allowed');
  const real = fs.realpathSync(path.join(root, rel));
  const base = fs.realpathSync(root);
  if (real !== base && !real.startsWith(base + path.sep)) throw Error('Path escapes the repository');
  if (FORBIDDEN.test(path.relative(base, real).split(path.sep).join('/'))) throw Error('Path not allowed');
  return real;
}

/** Literal (default) or regex search over declared repositories; protected paths are never read. */
function searchCode({query, regex = false, repo, glob, maxResults = 30}) {
  if (typeof query !== 'string' || !query.length || query.length > 200) throw Error('query must be 1-200 characters');
  const limit = Math.min(Math.max(1, Number(maxResults) || 30), 50);
  const selected = repos.filter(r => !repo || r.id === repo);
  if (!selected.length) throw Error('Unknown repository');
  const hits = [];
  for (const r of selected) {
    const rg = spawnSync('rg', ['--line-number', '--no-heading', '--color', 'never', '--sort', 'path', '--max-count', '5', '--max-filesize', '1M', '--hidden', '--no-ignore-vcs',
      ...(regex ? ['--regexp', query] : ['--fixed-strings', '--regexp', query]),
      ...(typeof glob === 'string' && /^[\w*./{},-]{1,80}$/.test(glob) ? ['--glob', glob] : []),
      '--glob', '!**/.env*', '--glob', '!**/.git/**', '--glob', '!**/.secrets/**', '--glob', '!**/node_modules/**', '--glob', '!**/build/**', '--glob', '!*.{pem,key,jks,keystore,p12,p8,pfx}',
      '--glob', '!**/{google-services.json,GoogleService-Info.plist,key.properties,local.properties,keystore.properties}', '.'], {cwd: r.root, encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1024 * 1024});
    let lines;
    if (rg.error?.code === 'ENOENT' && !glob) {
      // Portable fallback when ripgrep is absent: bounded JS walk.
      lines = [];
      const re = regex ? new RegExp(query) : null;
      const walk = rel => {
        if (lines.length >= limit * 4 || FORBIDDEN.test(rel)) return;
        const abs = path.join(r.root, rel);
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink()) return;
        if (st.isDirectory()) { for (const e of fs.readdirSync(abs).sort()) walk(rel ? rel + '/' + e : e); return; }
        if (st.size > 1024 * 1024) return;
        fs.readFileSync(abs, 'utf8').split('\n').forEach((l, i) => { if (re ? re.test(l) : l.includes(query)) lines.push(`${rel}:${i + 1}:${l}`); });
      };
      walk('');
    } else {
      if (rg.error || (rg.status !== 0 && rg.status !== 1)) throw Error('Source search did not complete');
      lines = rg.stdout.split('\n').filter(Boolean).map(l => l.replace(/^\.\//, ''));
    }
    for (const l of lines) {
      const file = l.split(':', 1)[0];
      if (!FORBIDDEN.test(file) && hits.length < limit) hits.push(`${r.id}/${l.slice(0, 300)}`);
    }
  }
  return untrusted(hits.join('\n') || '(no matches)', 'code-search');
}

/** Search hits are printed as "<repo>/<path>"; models often pass that whole string as the path. Accept it deterministically. */
function repoPath(r, file) {
  const rel = String(file).replace(/^\.\//, '');
  if (rel.startsWith(r.id + '/') && !fs.existsSync(path.join(r.root, rel))) return rel.slice(r.id.length + 1);
  return rel;
}

function readSource({repo, file, startLine = 1, endLine}) {
  const r = repos.find(x => x.id === repo);
  if (!r) throw Error('Unknown repository');
  const abs = insideRepo(r.root, repoPath(r, file));
  if (fs.statSync(abs).size > 1024 * 1024) throw Error('File too large');
  const all = fs.readFileSync(abs, 'utf8').split('\n');
  const from = Math.max(1, Number(startLine) || 1), to = Math.min(all.length, Number(endLine) || from + 199, from + 399);
  return untrusted(all.slice(from - 1, to).map((l, i) => `${from + i}: ${l}`).join('\n'), `source:${repo}`);
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const templateMatch = (pattern, actual) => new RegExp('^' + pattern.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/]+') + '/?$').test(actual.replace(/\/$/, '') + '/') ||
  pattern.replace(/\/$/, '') === actual.replace(/\/$/, '');
const specs = () => (context.openapi ?? []).filter(s => s && typeof s.file === 'string' && fs.existsSync(s.file)).map(s => ({label: s.label ?? path.basename(s.file), spec: JSON.parse(fs.readFileSync(s.file, 'utf8'))}));
/** One operation from each available schema (live snapshot and committed specs), instead of whole documents. */
function lookupOpenapi({path: wanted, method}) {
  if (typeof wanted !== 'string' || !wanted.startsWith('/')) throw Error('path must start with /');
  const out = [];
  for (const {label, spec} of specs()) {
    for (const [p, item] of Object.entries(spec.paths ?? {})) {
      if (!templateMatch(p, wanted)) continue;
      for (const m of METHODS.filter(m => item[m] && (!method || m === String(method).toLowerCase()))) {
        const op = item[m];
        out.push({schema: label, method: m.toUpperCase(), path: p, operationId: op.operationId, security: op.security ?? spec.security ?? null,
          parameters: (op.parameters ?? []).map(x => ({name: x.name, in: x.in, required: !!x.required})), requestBody: op.requestBody?.content ? Object.keys(op.requestBody.content) : [],
          responses: Object.keys(op.responses ?? {})});
      }
    }
  }
  return untrusted(JSON.stringify(out.length ? out : {notFound: wanted, schemas: specs().map(s => s.label)}, null, 1), 'openapi');
}

function correlatedLogs({contains, limit = 80}) {
  const file = context.logs?.file;
  if (!file || !fs.existsSync(file)) return untrusted('(no correlated logs were captured for this job)', 'logs');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l && (!contains || l.includes(String(contains).slice(0, 100))));
  return untrusted(lines.slice(-Math.min(Number(limit) || 80, 200)).join('\n'), 'logs:' + (context.logs.runId ?? 'job'));
}

function incidentHistory({location, defectClass}) {
  const list = (context.incidents ?? []).filter(i => (!location || i.location === location) && (!defectClass || i.defectClass === defectClass));
  return untrusted(JSON.stringify(list.slice(0, 30), null, 1), 'incident-history');
}

const TOOLS = [
  {name: 'context', description: 'Read verified job history, acceptance requirements, stack skills and Spec Sheet invariants for this job.', inputSchema: {type: 'object', properties: {}, additionalProperties: false}, run: () => text(JSON.stringify({instructions: context.instructions, writablePaths: context.writablePaths, invariants: context.invariants ?? [], stackTags: context.stackTags ?? [], skills: context.skills ?? [], repos: repos.map(r => r.id)}))},
  {name: 'search_code', description: 'Search the declared repositories (literal by default, regex when regex=true). Each hit is "<repo>/<path>:<line>:<text>": pass <repo> and <path> separately to read_source. Secrets and env files are never searched.', inputSchema: {type: 'object', properties: {query: {type: 'string'}, regex: {type: 'boolean'}, repo: {type: 'string'}, glob: {type: 'string'}, maxResults: {type: 'number'}}, required: ['query'], additionalProperties: false}, run: a => text(searchCode(a))},
  {name: 'read_source', description: 'Read up to 400 lines of one file from a declared repository. `file` is relative to that repository root (without the repo id prefix).', inputSchema: {type: 'object', properties: {repo: {type: 'string'}, file: {type: 'string'}, startLine: {type: 'number'}, endLine: {type: 'number'}}, required: ['repo', 'file'], additionalProperties: false}, run: a => text(readSource(a))},
  {name: 'lookup_openapi', description: 'Return one endpoint from the live schema snapshot and the committed specs (not the whole document).', inputSchema: {type: 'object', properties: {path: {type: 'string'}, method: {type: 'string'}}, required: ['path'], additionalProperties: false}, run: a => text(lookupOpenapi(a))},
  {name: 'get_correlated_logs', description: "Backend log lines that carry this job's X-TestingAgent-Run id (redacted).", inputSchema: {type: 'object', properties: {contains: {type: 'string'}, limit: {type: 'number'}}, additionalProperties: false}, run: a => text(correlatedLogs(a))},
  {name: 'get_incident_history', description: 'Earlier occurrences and audited dismissals for related probes.', inputSchema: {type: 'object', properties: {location: {type: 'string'}, defectClass: {type: 'string'}}, additionalProperties: false}, run: a => text(incidentHistory(a))},
];

const reply = (id, payload) => process.stdout.write(JSON.stringify({jsonrpc: '2.0', id, ...payload}) + '\n');
const lines = readline.createInterface({input: process.stdin});
for await (const line of lines) {
  let req;
  try {
    req = JSON.parse(line);
    if (req.id === undefined) continue;
    if (req.method === 'initialize') reply(req.id, {result: {protocolVersion: '2024-11-05', capabilities: {tools: {}}, serverInfo: {name: 'testingagent-job', version: '0.2.0'}}});
    else if (req.method === 'ping') reply(req.id, {result: {}});
    else if (req.method === 'tools/list') reply(req.id, {result: {tools: TOOLS.map(({run, ...t}) => t)}});
    else if (req.method === 'tools/call') {
      const tool = TOOLS.find(t => t.name === req.params?.name);
      if (!tool) reply(req.id, {error: {code: -32601, message: 'Unknown tool'}});
      else {
        try { reply(req.id, {result: tool.run(req.params?.arguments ?? {})}); }
        catch (e) { reply(req.id, {result: {isError: true, content: [{type: 'text', text: String(e.message ?? e).slice(0, 200)}]}}); }
      }
    } else reply(req.id, {error: {code: -32601, message: 'Unsupported method'}});
  } catch {
    if (req?.id !== undefined) reply(req.id, {error: {code: -32602, message: 'Invalid request'}});
  }
}
process.exit(0);

import fs from 'node:fs';
import path from 'node:path';
import {workerConfig} from '../../config.ts';
import {under} from '../../runtime.ts';

/** Resolve a declared repository (read-only use) via the worker's named workspace roots. */
export function resolveRepo(job: any, repoId: string) {
  const ref = (job.project.repos ?? []).find((r: any) => r.id === repoId);
  if (!ref) throw Error('Unknown repository ' + repoId);
  const base = workerConfig.workspaceRoots[ref.workspace];
  if (!base) throw Error(`Workspace ${ref.workspace} is not configured (testingagent worker configure --workspace ${ref.workspace}=/path)`);
  return under(base, path.join(base, ref.path));
}

/** Files that TestingAgent never reads from target repositories. */
export const FORBIDDEN_REPO_PATH = /(^|\/)(\.env[^/]*|\.secrets|.*\.(pem|key|jks|keystore|p12|p8)|keystore\.properties|local\.properties|google-services\.json|GoogleService-Info\.plist)$|(^|\/)(\.git|node_modules|build|\.venv[^/]*|__pycache__)(\/|$)/;

export function readRepoFile(root: string, relative: string) {
  if (FORBIDDEN_REPO_PATH.test(relative)) throw Error('Refusing to read a protected file: ' + relative);
  return fs.readFileSync(under(root, path.join(root, relative)), 'utf8');
}

const MAX_FILES = 2000;

/** Walk declared source directories (read-only), skipping protected paths. */
function sourceFiles(root: string, dirs: string[], ext: RegExp) {
  const out: string[] = [];
  const walk = (rel: string) => {
    if (out.length >= MAX_FILES || FORBIDDEN_REPO_PATH.test(rel)) return;
    const abs = under(root, path.join(root, rel));
    if (!fs.existsSync(abs)) return;
    if (fs.statSync(abs).isDirectory()) for (const e of fs.readdirSync(abs).sort()) walk(path.join(rel, e));
    else if (ext.test(rel)) out.push(rel);
  };
  for (const d of dirs) walk(d);
  return out;
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * TypeScript/JavaScript HTTP clients: string literals that start with the API path prefix. A template may start with a
 * path constant of the same file (`${root}/x`). The method is known when it stands next to the path in a request
 * object (`{method: "POST", url: "/x"}`). Test files are not client code.
 */
export function tsHttpCallsites(root: string, dirs: string[], pathPrefix: string, basePath = '') {
  const p = escape(pathPrefix);
  const re = new RegExp(`(['"])(${p}[^'"\`\\s)]+)\\1|\`((?:${p}|\\$\\{\\w+\\}/)(?:\\$\\{[^}]*\\}|[^\`\\s$])*)\``, 'g');
  return sourceFiles(root, dirs, /(?<!\.(test|spec))\.(ts|tsx|js|jsx|mjs)$/).flatMap(file => {
    const text = readRepoFile(root, file);
    const constants = new Map([...text.matchAll(/const\s+(\w+)\s*=\s*['"](\/[^'"\s]*)['"]/g)].map(m => [m[1], m[2]]));
    const prefixes = new Set([...constants].filter(([name]) => text.includes('`${' + name + '}/')).map(([, value]) => value));
    return [...text.matchAll(re)].flatMap(m => {
      // `const root = "/x"` that templates of this file build on is a prefix, not a call.
      if (m[2] && prefixes.has(m[2]) && /const\s+\w+\s*=\s*$/.test(text.slice(0, m.index))) return [];
      const raw = m[2] ?? m[3].replace(/^\$\{(\w+)\}/, (whole, name) => constants.get(name) ?? whole);
      if (!raw.startsWith(pathPrefix)) return [];
      const end = m.index + m[0].length;
      const before = text.slice(0, m.index), after = text.slice(end, end + 200);
      const near = /\b(?:url|path)\s*:\s*$/.test(before) ? before.slice(before.lastIndexOf('{') + 1) + ' ' + after.split(/[{}]/)[0] : '';
      const method = /\bmethod\s*:\s*['"](GET|POST|PUT|PATCH|DELETE)['"]/i.exec(near)?.[1].toUpperCase();
      return [{path: basePath + raw, file: path.basename(file), ...(method ? {method} : {})}];
    });
  });
}

/**
 * Dart HTTP clients: `const <prefix>X = '/path'` constants. Paths under a configured service prefix
 * (e.g. /msg, /chat) are origin-relative; all others are appended to `basePath`.
 */
export function dartHttpCallsites(root: string, files: string[], opts: {constantPrefix?: string; basePath?: string; servicePrefixes?: string[]} = {}) {
  const re = new RegExp(`const\\s+(${escape(opts.constantPrefix ?? '')}\\w*)\\s*=\\s*['"](\\/[^'"]*)['"]`, 'g');
  return files.flatMap(file => [...readRepoFile(root, file).matchAll(re)].map(m => ({
    name: m[1],
    path: (opts.servicePrefixes ?? []).some(p => m[2].startsWith(p + '/')) ? m[2] : (opts.basePath ?? '') + m[2],
  })));
}

/** Generated clients: the operations of the OpenAPI document the client was generated from. */
export function openapiClientCallsites(root: string, spec: string, parse: (text: string) => any, operations: (spec: any) => {method: string; path: string}[]) {
  return operations(parse(readRepoFile(root, spec))).map(o => ({path: o.path, name: `${o.method} ${o.path}`}));
}

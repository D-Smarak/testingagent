import fs from 'node:fs';
import path from 'node:path';
import type {Citation} from '../../../../contracts/src/index.ts';
import {redactText} from '../../shared/redact.ts';

/**
 * Deterministic grounding for model diagnoses. A citation counts only when (1) it names a declared repository and
 * a permitted path inside it, (2) the quoted text really occurs within ±WINDOW lines of the cited line, and (3) the
 * model actually saw that location through a read-only tool in this session. Everything else is dropped and
 * counted, so a fluent but invented root cause cannot reach the dossier as fact.
 */
export const WINDOW = 3;
export const MIN_QUOTE = 8;
/** Same protected-path rule as the job MCP server: env files, secrets, keys, VCS and build output are never cited. */
export const FORBIDDEN = /(^|\/)(\.env[^/]*|\.secrets|\.git|node_modules|build|\.dart_tool|__pycache__|\.venv[^/]*)(\/|$)|\.(pem|key|jks|keystore|p12|p8|pfx)$|(^|\/)(google-services\.json|GoogleService-Info\.plist|key\.properties|local\.properties|keystore\.properties)$/i;

/** The job MCP server redacts a little more than redactText (key=value assignments); mirror it for comparisons. */
const mcpRedact = (s: string) => redactText(s).replace(/((?:password|passwd|secret|api[_-]?key|token)\s*[=:]\s*)['"]?[^\s'",;]{4,}/gi, '$1[REDACTED]');
export const normalize = (s: string) => mcpRedact(String(s)).replace(/\[REDACTED[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();

/** Locations the model has seen: repo/file → line ranges, from read_source and search_code results. */
export type Observed = Map<string, [number, number][]>;
const key = (repo: string, file: string) => `${repo}\u0000${file.replace(/^\.\//, '')}`;

/** Search hits print "<repo>/<path>"; a citation or read that repeats the repo id is mapped to the real path when only that exists. */
export function repoRelative(root: string, repo: string, file: string) {
  const rel = String(file).replace(/^\.\//, '');
  return rel.startsWith(repo + '/') && !fs.existsSync(path.join(root, rel)) && fs.existsSync(path.join(root, rel.slice(repo.length + 1))) ? rel.slice(repo.length + 1) : rel;
}

export function recordObservation(observed: Observed, tool: string, args: any, result: string, repos: {id: string; root: string}[] = []) {
  const add = (repo: string, file: string, from: number, to: number) => {
    if (!repo || !file || !Number.isFinite(from) || !Number.isFinite(to)) return;
    const k = key(repo, file);
    observed.set(k, [...(observed.get(k) ?? []), [from, to]]);
  };
  if (tool === 'read_source') {
    const numbers = [...result.matchAll(/^(\d+): /gm)].map(m => Number(m[1]));
    const repo = String(args?.repo ?? ''), root = repos.find(r => r.id === repo)?.root;
    const file = root ? repoRelative(root, repo, String(args?.file ?? '')) : String(args?.file ?? '');
    if (numbers.length) add(repo, file, Math.min(...numbers), Math.max(...numbers));
  } else if (tool === 'search_code') {
    // Hits are "<repo>/<file>:<line>:<text>"; repo ids never contain "/".
    for (const m of result.matchAll(/^([a-z0-9][a-z0-9-]{0,60})\/(.+?):(\d+):/gm)) add(m[1], m[2], Number(m[3]), Number(m[3]));
  }
}

export function seen(observed: Observed, repo: string, file: string, line: number) {
  return (observed.get(key(repo, file)) ?? []).some(([from, to]) => line >= from - WINDOW && line <= to + WINDOW);
}

export type CitationCheck = {ok: true} | {ok: false; reason: string};

export function verifyCitation(c: Citation, repos: {id: string; root: string}[], observed: Observed): CitationCheck {
  const repo = repos.find(r => r.id === c.repo);
  if (!repo) return {ok: false, reason: 'undeclared repository'};
  const rel = repoRelative(repo.root, c.repo, c.file);
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..') || FORBIDDEN.test(rel)) return {ok: false, reason: 'path not permitted'};
  let real: string;
  try {
    real = fs.realpathSync(path.join(repo.root, rel));
  } catch {
    return {ok: false, reason: 'file does not exist'};
  }
  const base = fs.realpathSync(repo.root);
  if (!real.startsWith(base + path.sep) || FORBIDDEN.test(path.relative(base, real).split(path.sep).join('/'))) return {ok: false, reason: 'path escapes repository'};
  const stat = fs.statSync(real);
  if (!stat.isFile() || stat.size > 1024 * 1024) return {ok: false, reason: 'not a readable source file'};
  const lines = fs.readFileSync(real, 'utf8').split('\n');
  if (c.line > lines.length) return {ok: false, reason: 'line out of range'};
  const quote = normalize(c.quote);
  if (quote.replace(/[^A-Za-z0-9]/g, '').length < MIN_QUOTE - 2 || quote.length < MIN_QUOTE) return {ok: false, reason: 'quote too short to verify'};
  const from = Math.max(0, c.line - 1 - WINDOW), to = Math.min(lines.length, c.line + WINDOW);
  const window = lines.slice(from, to).map(normalize);
  const found = window.some(l => l.includes(quote)) || window.join(' ').includes(quote);
  if (!found) return {ok: false, reason: 'quote not found near cited line'};
  if (!seen(observed, c.repo, rel, c.line)) return {ok: false, reason: 'location was never read in this session'};
  return {ok: true};
}

/** A log quote must be a substring of a captured (already redacted) correlated log line. */
export function verifyLogQuote(quote: string, logLines: string[]) {
  const q = normalize(quote);
  return q.length >= MIN_QUOTE && logLines.some(l => normalize(l).includes(q));
}

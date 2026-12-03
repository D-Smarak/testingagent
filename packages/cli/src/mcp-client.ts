import fs from 'node:fs';
import {Command} from 'commander';
import {createDevMcp, serveStdio, type CoordinatorCall} from '../../integrations/src/dev-mcp.ts';

/**
 * C1 standalone MCP client mode: `testingagent mcp --server <url> --token-file <path>`.
 *
 * Runs on a machine with no coordinator config. It imports only the developer MCP and Node built-ins (no coordinator,
 * worker or CLI config modules; enforced by scripts/arch-guard.ts rule `mcp-client-boundary`), so it never creates
 * `.state/` or `.secrets/` and never reads coordinator files. It speaks to the coordinator with a `developer` token,
 * and offers only the developer-safe tools; the coordinator's developer allowlist is the real boundary.
 */

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** https anywhere; plain http only to loopback (the token must never cross a network in clear text). */
export function parseServer(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Error('--server must be an absolute http(s) URL');
  }
  if (url.username || url.password || url.search || url.hash) throw Error('--server must not carry credentials, a query or a fragment');
  if (url.protocol === 'http:' && !LOOPBACK.has(url.hostname) && !url.hostname.startsWith('127.')) throw Error('--server over plain http is allowed only for loopback; use https');
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw Error('--server must be an http(s) URL');
  return url.origin + url.pathname.replace(/\/+$/, '');
}

/** Read the developer token: a regular file (no symlink), owned by this user, mode 0600 (or stricter). */
export function readTokenFile(file: string) {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e: any) {
    throw Error(e?.code === 'ELOOP' ? '--token-file must not be a symlink' : `--token-file cannot be opened (${e?.code ?? 'error'})`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw Error('--token-file must be a regular file');
    if ((st.mode & 0o077) !== 0) throw Error(`--token-file must be mode 0600 (it is ${(st.mode & 0o777).toString(8).padStart(4, '0')}); run: chmod 600 <file>`);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw Error('--token-file must be owned by the current user');
    if (st.size > 4096) throw Error('--token-file is too large to be a token');
    const token = fs.readFileSync(fd, 'utf8').trim();
    if (!/^[A-Za-z0-9_.~+/=-]{20,512}$/.test(token)) throw Error('--token-file does not contain a token');
    return token;
  } finally {
    fs.closeSync(fd);
  }
}

/** HTTP client for the developer token; errors carry the coordinator's (already redacted) message, never the token. */
export function developerCall(server: string, token: string, fetchImpl: typeof fetch = fetch): CoordinatorCall {
  return async (method, path, body, timeoutMs = 120_000) => {
    const r = await fetchImpl(server + '/api/v1' + path, {
      method,
      headers: {Authorization: 'Bearer ' + token, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    const result: any = await r.json().catch(() => ({}));
    if (!r.ok) throw Error(String(result?.error || 'API ' + r.status));
    return result;
  };
}

export function createClientMcp(opts: {server: string; tokenFile: string; project?: string; environment?: string; fetchImpl?: typeof fetch}) {
  const environment = opts.environment ?? 'local';
  if (environment === 'production') throw Error('testingagent mcp refuses production environments');
  const server = parseServer(opts.server);
  const token = readTokenFile(opts.tokenFile);
  // `root` is used only by the draft-writing tools, which the developer toolset does not offer.
  return createDevMcp({call: developerCall(server, token, opts.fetchImpl), root: process.cwd(), defaultProject: opts.project, environment, toolset: 'developer'});
}

export async function runClientMcp(opts: {server: string; tokenFile: string; project?: string; environment?: string}) {
  await serveStdio(createClientMcp(opts));
}

/** The CLI program for the standalone mode: only `mcp`, with the same flags as the full CLI's `mcp` command. */
export function standaloneProgram() {
  const program = new Command().name('testingagent');
  program
    .command('mcp')
    .description('Standalone developer MCP client (stdio JSON-RPC) over a developer token; no local coordinator config')
    .requiredOption('--server <url>', 'Coordinator base URL (https, or http on loopback)')
    .requiredOption('--token-file <path>', 'File with the developer token (mode 0600, owned by you)')
    .option('--project <name>', 'Default project for tools that take one')
    .option('--environment <name>', 'Environment (production is refused)', 'local')
    .action(opts => runClientMcp({server: opts.server, tokenFile: opts.tokenFile, project: opts.project, environment: opts.environment}));
  return program;
}

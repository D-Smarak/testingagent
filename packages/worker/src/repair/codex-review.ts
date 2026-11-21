import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {run, state} from '../runtime.ts';
import {redactText} from '../shared/redact.ts';
import {SUBSCRIPTION_MODEL} from '../../../contracts/src/models.ts';

/**
 * Structured answers from the owner's Codex CLI sign-in (role value `codex:<model>`, owner-approved 2026-11-21).
 *
 * Codex is an agent with a shell tool, and its own read-only sandbox may still read the whole disk. The review
 * input (a model-written patch and target check output) is untrusted, so Codex runs inside bubblewrap with
 * a minimal filesystem view: read-only system directories, an empty work directory, and a dedicated Codex
 * home that contains only the sign-in file. Host home directories, this repository, TestingAgent state,
 * `.secrets` and target repositories are not mounted. Network is kept only because Codex must reach its API.
 * The answer is constrained by `--output-schema` and redacted before it is stored.
 */
export type CodexSchema = {type: 'object'; properties: Record<string, unknown>; required: string[]; additionalProperties: false};

export function codexBinary() {
  const explicit = process.env.TESTINGAGENT_CODEX_BIN;
  if (explicit) return fs.existsSync(explicit) ? fs.realpathSync(explicit) : undefined;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'codex');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.realpathSync(candidate);
    } catch {}
  }
  return undefined;
}

export function codexAuthFile() {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
}

function bwrapBinary() {
  for (const dir of (process.env.PATH ?? '/usr/bin').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'bwrap');
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** bubblewrap arguments for one isolated Codex run; exported for the isolation test. */
export function sandboxArgs(opts: {codex: string; auth: string; home: string; work: string; schema: string; model: string; command?: string}) {
  const systemDirs = ['/usr'];
  const etc = ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/passwd', '/etc/pki', '/etc/ssl', '/etc/ca-certificates', '/etc/crypto-policies'];
  const command = opts.command ?? `exec /opt/codex exec -m '${opts.model}' -s read-only --ephemeral --skip-git-repo-check --ignore-user-config --output-schema /opt/schema.json -o /work/answer.json - < /work/prompt.txt`;
  return [
    '--die-with-parent', '--unshare-all', '--share-net', '--new-session', '--clearenv',
    ...systemDirs.flatMap(d => ['--ro-bind', d, d]),
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    ...etc.flatMap(f => ['--ro-bind-try', f, f]),
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--bind', opts.home, '/codex-home', '--bind', opts.auth, '/codex-home/auth.json',
    '--ro-bind', opts.codex, '/opt/codex', '--ro-bind', opts.schema, '/opt/schema.json', '--bind', opts.work, '/work', '--chdir', '/work',
    '--setenv', 'HOME', '/work', '--setenv', 'CODEX_HOME', '/codex-home', '--setenv', 'PATH', '/usr/bin',
    '/usr/bin/bash', '-c', command,
  ];
}

export async function codexStructured(model: string, prompt: string, schema: CodexSchema, opts: {timeoutMs?: number; signal?: AbortSignal} = {}) {
  const role = 'codex:' + model.replace(/^codex:/, '');
  if (!SUBSCRIPTION_MODEL.test(role)) throw Error('Invalid Codex model id');
  const slug = role.slice('codex:'.length);
  if (process.platform !== 'linux') throw Error('The Codex reviewer requires Linux bubblewrap isolation');
  const bwrap = bwrapBinary(), codex = codexBinary(), auth = codexAuthFile();
  if (!bwrap) throw Error('The Codex reviewer requires bubblewrap (bwrap); refusing to run Codex unsandboxed');
  if (!codex) throw Error('Codex CLI not found (set TESTINGAGENT_CODEX_BIN or put codex on PATH)');
  if (!fs.existsSync(auth)) throw Error('Codex is not signed in on this host (run `codex login`)');
  const base = path.join(state, 'codex-review');
  const home = path.join(base, 'home');
  const work = path.join(base, 'runs', crypto.randomUUID());
  fs.mkdirSync(home, {recursive: true, mode: 0o700});
  fs.mkdirSync(work, {recursive: true, mode: 0o700});
  try {
    if (!fs.existsSync(path.join(home, 'auth.json'))) fs.writeFileSync(path.join(home, 'auth.json'), '', {mode: 0o600});
    fs.writeFileSync(path.join(home, 'config.toml'), `model = "${slug}"\n`);
    fs.writeFileSync(path.join(work, 'prompt.txt'), prompt);
    const schemaFile = path.join(work, '..', path.basename(work) + '.schema.json');
    fs.writeFileSync(schemaFile, JSON.stringify(schema));
    const started = Date.now();
    const r = await run(bwrap, sandboxArgs({codex, auth, home, work, schema: schemaFile, model: slug}), {timeout: opts.timeoutMs ?? 600_000, signal: opts.signal, rawEnv: {PATH: process.env.PATH ?? '/usr/bin'}});
    fs.rmSync(schemaFile, {force: true});
    const answerFile = path.join(work, 'answer.json');
    const tokens = Number((r.stdout + r.stderr).match(/tokens used\s+([\d,]+)/)?.[1]?.replace(/,/g, '')) || undefined;
    if (!fs.existsSync(answerFile)) throw Error(`Codex reviewer produced no answer (exit ${r.code}): ` + redactText((r.stderr || r.stdout).slice(-400)));
    const text = redactText(fs.readFileSync(answerFile, 'utf8'));
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(text);
    } catch {
      throw Error('Codex reviewer returned invalid JSON');
    }
    for (const key of schema.required) if (!(key in value)) throw Error('Codex reviewer omitted ' + key);
    return {value, text, ms: Date.now() - started, tokens, model: role};
  } finally {
    fs.rmSync(work, {recursive: true, force: true});
  }
}

/** Independent patch review through Codex: same contract as the gateway reviewer ({accept, reason}). */
export async function codexIndependentReview(model: string, system: string, user: string, signal?: AbortSignal) {
  const schema: CodexSchema = {type: 'object', properties: {accept: {type: 'boolean'}, reason: {type: 'string'}}, required: ['accept', 'reason'], additionalProperties: false};
  const prompt = `${system}\n\nDo not run shell commands or read files: everything you need is below.\n\n${user}`;
  return codexStructured(model, prompt, schema, {signal});
}

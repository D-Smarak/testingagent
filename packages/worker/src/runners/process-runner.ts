import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {root} from '../config.ts';
import {safeText} from '../runtime.ts';

/** Scripts under the TestingAgent repository are reviewed code; anything else is untrusted. */
export function scriptTrust(file: string): 'trusted' | 'untrusted' {
  const real = fs.realpathSync(file);
  const base = fs.realpathSync(root);
  const inside = (dir: string) => real.startsWith(path.join(base, dir) + path.sep);
  return inside('fixtures') || inside('targets') || inside('tests/fixtures') ? 'trusted' : 'untrusted';
}

/** Minimal environment for a script child: no inherited worker/user variables, private HOME. */
export function childEnv(home: string, extra: Record<string, string> = {}) {
  const pick = (k: string) => (process.env[k] ? {[k]: process.env[k]!} : {});
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: home,
    TMPDIR: home,
    ...pick('LANG'),
    ...pick('TZ'),
    PLAYWRIGHT_BROWSERS_PATH: path.join(root, '.tools/playwright'),
    ...pick('PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'),
    ...pick('PLAYWRIGHT_FIREFOX_EXECUTABLE_PATH'),
    ...pick('PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH'),
    ...extra,
  };
}

/**
 * Run a Node child (TestingAgent-owned entry) with an allowlisted environment, cwd and HOME inside
 * the job directory, optional secret input over stdin only, and process-group kill on abort/timeout.
 */
export async function runNodeChild(entry: string, args: string[], opts: {jobDir: string; timeoutMs: number; signal?: AbortSignal; stdin?: string; extraEnv?: Record<string, string>; nodeArgs?: string[]}) {
  const home = path.join(opts.jobDir, 'runner-home');
  fs.mkdirSync(home, {recursive: true, mode: 0o700});
  return new Promise<{code: number; stdout: string; stderr: string}>((resolve, reject) => {
    // process-supervisor binds the child's process group to this worker's lifetime.
    const child = spawn('python3', [path.join(root, 'scripts/process-supervisor.py'), process.execPath, ...(opts.nodeArgs ?? []), entry, ...args], {cwd: opts.jobDir, env: childEnv(home, opts.extraEnv), detached: true, stdio: ['pipe', 'pipe', 'pipe']});
    let stdout = '', stderr = '', settled = false;
    const kill = () => {
      try {
        process.kill(-child.pid!, 'SIGTERM');
      } catch {}
    };
    const timer = setTimeout(kill, opts.timeoutMs);
    if (opts.signal?.aborted) kill();
    opts.signal?.addEventListener('abort', kill, {once: true});
    child.stdin.end(opts.stdin ?? '');
    child.stdout.on('data', b => stdout.length < 2_000_000 && (stdout += b.toString()));
    child.stderr.on('data', b => stderr.length < 2_000_000 && (stderr += b.toString()));
    const done = () => {
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
    };
    child.on('error', e => !settled && (done(), reject(e)));
    child.on('close', code => !settled && (done(), resolve({code: code ?? -1, stdout: safeText(stdout), stderr: safeText(stderr)})));
  });
}

/**
 * M9: a long-lived Node child with a JSON-lines request/response channel (warm interactive sessions). Same isolation as
 * `runNodeChild` (process-supervisor, allowlisted env, private HOME, process-group kill on abort); one request at a time.
 * Responses are redacted by the caller; the child never receives secrets except through the initial `stdinInit` line.
 */
export function startNodeSession(entry: string, args: string[], opts: {jobDir: string; signal?: AbortSignal; extraEnv?: Record<string, string>; nodeArgs?: string[]; stdinInit?: string}) {
  const home = path.join(opts.jobDir, 'runner-home');
  fs.mkdirSync(home, {recursive: true, mode: 0o700});
  const child = spawn('python3', [path.join(root, 'scripts/process-supervisor.py'), process.execPath, ...(opts.nodeArgs ?? []), entry, ...args], {cwd: opts.jobDir, env: childEnv(home, opts.extraEnv), detached: true, stdio: ['pipe', 'pipe', 'pipe']});
  let buffer = '', stderr = '', seq = 0, exitCode: number | null = null;
  const waiters = new Map<number, {resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout}>();
  const kill = () => {
    try {
      process.kill(-child.pid!, 'SIGTERM');
    } catch {}
  };
  if (opts.signal?.aborted) kill();
  opts.signal?.addEventListener('abort', kill, {once: true});
  child.stderr.on('data', b => stderr.length < 200_000 && (stderr += b.toString()));
  child.stdout.on('data', b => {
    buffer += b.toString();
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      const w = typeof msg?.id === 'number' ? waiters.get(msg.id) : undefined;
      if (!w) continue;
      waiters.delete(msg.id);
      clearTimeout(w.timer);
      if (msg.error) w.reject(Error(safeText(String(msg.error)).slice(0, 500)));
      else w.resolve(msg.result);
    }
  });
  const exited = new Promise<number>(resolve => child.on('close', code => {
    exitCode = code ?? -1;
    opts.signal?.removeEventListener('abort', kill);
    for (const w of waiters.values()) {
      clearTimeout(w.timer);
      w.reject(Error('Session child exited: ' + safeText(stderr.slice(-300))));
    }
    waiters.clear();
    resolve(exitCode);
  }));
  if (opts.stdinInit !== undefined) child.stdin.write(opts.stdinInit.replace(/\n/g, ' ') + '\n');
  return {
    request(method: string, params: unknown, timeoutMs = 60_000): Promise<any> {
      if (exitCode !== null) return Promise.reject(Error('Session child is not running'));
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(Error(`Session request ${method} timed out`));
        }, timeoutMs);
        waiters.set(id, {resolve, reject, timer});
        child.stdin.write(JSON.stringify({id, method, params}) + '\n');
      });
    },
    async close(graceMs = 3000) {
      if (exitCode !== null) return exitCode;
      child.stdin.end();
      const t = setTimeout(kill, graceMs);
      const code = await exited;
      clearTimeout(t);
      return code;
    },
    exited,
    stderr: () => safeText(stderr.slice(-2000)),
  };
}
export type NodeSession = ReturnType<typeof startNodeSession>;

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

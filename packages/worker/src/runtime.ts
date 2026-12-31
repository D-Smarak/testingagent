import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {Readable} from 'node:stream';
import {spawn} from 'node:child_process';
import {Agent, fetch as undiciFetch} from 'undici';
import {resolveJavaHome, toolDirectories} from './platform/tools.ts';
import {root, state, workerConfig} from './config.ts';
import {redactSecretValuesDeep, redactText} from './shared/redact.ts';
import {markErrorClass} from './shared/error-class.ts';

export {root, state} from './config.ts';
export const toolBin = path.join(root, '.tools/bin');
export const adb = workerConfig.adb;
export const sdk = workerConfig.androidSdk;
export const javaHome = resolveJavaHome();

export const safeText = (s: string) => redactText(s);

/** Environment variables a child may inherit. Everything else in the caller's environment is dropped. */
const ENV_ALLOW = new Set([
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TERM', 'XDG_RUNTIME_DIR', 'DISPLAY', 'WAYLAND_DISPLAY',
  'JAVA_HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'CONTAINER_CONNECTION', 'DEVELOPER_DIR', 'HOMEBREW_PREFIX', 'FLUTTER_ROOT', 'CP_HOME_DIR',
  'ADB_PATH', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH', 'PLAYWRIGHT_FIREFOX_EXECUTABLE_PATH', 'PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH', 'GRADLE_USER_HOME', 'PUB_CACHE',
  // Coordinator origins, read by compose at `up` time (scripts/infra.py). Not secrets.
  'TA_PUBLIC_URL', 'TA_ALLOWED_ORIGINS',
]);
const ENV_ALLOW_PREFIX = ['LC_', 'TESTINGAGENT_'];
export function baseEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([k]) => ENV_ALLOW.has(k) || ENV_ALLOW_PREFIX.some(p => k.startsWith(p))));
}

export function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...baseEnv(),
    PATH: [...(javaHome ? [path.join(javaHome, 'bin')] : []), path.dirname(adb), ...toolDirectories()].join(path.delimiter),
    JAVA_HOME: javaHome,
    MAESTRO_CLI_NO_ANALYTICS: '1',
    ANDROID_HOME: sdk,
    ANDROID_SDK_ROOT: sdk,
    PLAYWRIGHT_BROWSERS_PATH: path.join(root, '.tools/playwright'),
    UV_CACHE_DIR: path.join(state, 'uv-cache'),
    ...extra,
  };
}

/** Run a command in its own process group, bounded by timeout/abort and by the worker's lifetime (process-supervisor). */
export async function run(command: string, args: string[], opts: {cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal; rawEnv?: NodeJS.ProcessEnv; reportTruncation?: boolean} = {}) {
  return new Promise<{code: number; stdout: string; stderr: string; truncated?: boolean}>((resolve, reject) => {
    const child = spawn('python3', [path.join(root, 'scripts/process-supervisor.py'), command, ...args], {
      cwd: opts.cwd || root,
      env: opts.rawEnv ?? env(opts.env),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', done = false;
    let truncated = false;
    // SIGTERM lets process-supervisor run its own TERM→KILL sequence on the job's process group (≈1.5 s).
    // Only if the supervisor itself is stuck do we SIGKILL it, well after that window, so the
    // grandchild group is never orphaned by killing the supervisor first.
    const kill = () => {
      try {
        process.kill(-child.pid!, 'SIGTERM');
      } catch {}
      setTimeout(() => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {}
      }, 6000).unref();
    };
    const timeout = setTimeout(kill, opts.timeout || 120000);
    if (opts.signal?.aborted) kill();
    opts.signal?.addEventListener('abort', kill, {once: true});
    child.stdout.on('data', b => {
      if (stdout.length < 4_000_000) stdout += b.toString();
      else truncated = true;
    });
    child.stderr.on('data', b => {
      if (stderr.length < 4_000_000) stderr += b.toString();
      else truncated = true;
    });
    const finish = () => {
      done = true;
      clearTimeout(timeout);
      opts.signal?.removeEventListener('abort', kill);
    };
    child.on('error', e => {
      if (!done) {
        finish();
        reject(e);
      }
    });
    const settle = (code: number | null) => {
      if (!done) {
        finish();
        resolve({code: code ?? -1, stdout: safeText(stdout), stderr: safeText(stderr),
          ...(opts.reportTruncation && truncated ? {truncated} : {})});
      }
    };
    child.on('close', settle);
    // A leaked descendant can keep the pipes open after the supervisor exits; never hang on it.
    child.on('exit', code => {
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        settle(code);
      }, 2000).unref();
    });
  });
}

export function under(base: string, candidate: string) {
  const b = fs.realpathSync(base);
  const c = fs.realpathSync(candidate);
  if (c !== b && !c.startsWith(b + path.sep)) throw Error('Path escapes registered root');
  return c;
}

/** Resolve a registered source path inside any configured workspace root (replaces the hardcoded home path). */
export function underWorkspace(candidate: string, roots = Object.values(workerConfig.workspaceRoots)) {
  for (const base of roots) {
    try {
      return under(base, candidate);
    } catch {}
  }
  throw Error('Path is outside every configured workspace root');
}

const attempts = new Map<string, string>();
export function clearAttempt(id: string) {
  attempts.delete(id);
}
export function setAttempt(id: string, fence: string) {
  attempts.set(id, fence);
}
export function evidenceDir(jobId: string) {
  if (!/^[a-f0-9-]{36}$/.test(jobId)) throw Error('Invalid job id');
  const p = path.join(state, 'spool', jobId, ...(attempts.has(jobId) ? [attempts.get(jobId)!] : []));
  fs.mkdirSync(p, {recursive: true, mode: 0o700});
  return p;
}

const MIME: Record<string, string> = {png: 'image/png', zip: 'application/zip', mp4: 'video/mp4', webm: 'video/webm', json: 'application/json', html: 'text/html', xml: 'application/xml'};

export async function hashFile(file: string) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return {sha256: hash.digest('hex'), size};
}

/** Describe an evidence file; hashes by streaming so large recordings never load into memory. */
export async function evidence(file: string, mime?: string) {
  const {sha256, size} = await hashFile(file);
  return {name: path.basename(file), path: file, mime: mime || MIME[path.extname(file).slice(1)] || 'text/plain', sha256, size};
}

export async function logEvidence(dir: string, name: string, text: string) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, safeText(text));
  return evidence(p);
}

export type WorkerCredentials = {id: string; token: string; server: string};
export function credentials(): WorkerCredentials {
  return JSON.parse(fs.readFileSync(path.join(root, '.secrets/worker.json'), 'utf8'));
}

/**
 * M9: one keep-alive connection pool for every worker → coordinator call (lease long-polls, heartbeats, step events,
 * results), instead of a fresh TCP handshake per request. Loopback coordinator only; no proxy, no TLS change.
 */
export const coordinatorAgent = new Agent({keepAliveTimeout: 30_000, keepAliveMaxTimeout: 60_000, connections: 16, pipelining: 1});

let cachedCredentials: {value: WorkerCredentials; mtimeMs: number} | undefined;
/** Worker credentials, re-read only when the file changes (M8 read and parsed it on every API call). */
function workerCredentials(): WorkerCredentials {
  const file = path.join(root, '.secrets/worker.json');
  const mtimeMs = fs.statSync(file).mtimeMs;
  if (!cachedCredentials || cachedCredentials.mtimeMs !== mtimeMs) cachedCredentials = {value: credentials(), mtimeMs};
  return cachedCredentials.value;
}

export async function api(url: string, body?: unknown, job?: any, method?: string, opts: {timeoutMs?: number; signal?: AbortSignal} = {}) {
  const c = workerCredentials();
  const headers: Record<string, string> = {Authorization: 'Bearer ' + c.token};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (job) headers['x-job-fence'] = job.fence;
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 20000);
  // Every failure here is the coordinator's, never the product's: marked so a job that dies on it is reported blocked.
  let r: Awaited<ReturnType<typeof undiciFetch>>, result: any;
  try {
    r = await undiciFetch(c.server + url, {method: method || (body === undefined ? 'GET' : 'POST'), headers, body: body === undefined ? undefined : JSON.stringify(body),
      signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout, dispatcher: coordinatorAgent});
    result = await r.json();
  } catch (e) {
    throw markErrorClass(e, 'coordinator-error');
  }
  if (!r.ok) throw markErrorClass(Error(result.error || 'Worker API ' + r.status), 'coordinator-error');
  return result;
}

/**
 * M9 live step progress (`POST /api/v1/worker/step-event`). Fire-and-forget: progress streaming must never slow or fail
 * a step, so errors are swallowed and at most one in-flight request per job is queued (older updates are coalesced).
 */
const stepQueues = new Map<string, {busy: boolean; next?: Record<string, unknown>}>();
export function stepEvent(job: any, rawStep: Record<string, unknown>) {
  if (!job?.id || !job?.fence) return;
  const step = redactSecretValuesDeep(rawStep);
  const q = stepQueues.get(job.id) ?? {busy: false};
  stepQueues.set(job.id, q);
  if (q.busy) {
    q.next = step;
    return;
  }
  q.busy = true;
  const send = (value: Record<string, unknown>) => {
    api('/api/v1/worker/step-event', {jobId: job.id, fence: job.fence, step: value}, undefined, undefined, {timeoutMs: 5000})
      .catch(() => undefined)
      .finally(() => {
        const pending = q.next;
        q.next = undefined;
        if (pending) send(pending);
        else {
          q.busy = false;
          stepQueues.delete(job.id);
        }
      });
  };
  send(step);
}

/** Stream an evidence file to the coordinator; the coordinator verifies size and sha256 in flight. */
export async function upload(job: any, item: any) {
  const c = credentials();
  const size = fs.statSync(item.path).size;
  const response = await fetch(`${c.server}/api/v1/jobs/${job.id}/artifacts`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + c.token,
      'x-job-fence': job.fence,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(size),
      'x-artifact-size': String(size),
      'x-artifact-name': item.name.replace(/[^a-zA-Z0-9._-]/g, '_'),
      'x-artifact-mime': item.mime,
      'x-artifact-sha256': item.sha256,
    },
    body: Readable.toWeb(fs.createReadStream(item.path)) as any,
    duplex: 'half',
    signal: AbortSignal.timeout(Math.min(30 * 60_000, 30_000 + Math.ceil(size / (1024 * 1024)) * 1000)),
  } as RequestInit);
  const value: any = await response.json();
  if (!response.ok) throw Error(value.error || 'Artifact upload failed');
  return value;
}

/**
 * Stream an uploaded build (apk-import) from the coordinator to a local file. Fenced to the running job; the body is never
 * buffered. Returns the byte count; the caller verifies the sha256.
 */
/**
 * Upper bound for one build download. 2026-12-05: a 638 MB staging APK took 26.6 minutes from the coordinator to the Mac
 * worker (about 0.3 MB/s on that path; cause not yet found), 3.4 minutes short of the former 30-minute bound.
 */
export const BUILD_DOWNLOAD_TIMEOUT_MS = 90 * 60_000;

export async function downloadBuildUpload(job: any, destination: string, opts: {signal?: AbortSignal; maxBytes?: number} = {}) {
  const c = workerCredentials();
  const response = await undiciFetch(`${c.server}/api/v1/jobs/${job.id}/build-upload`, {
    headers: {Authorization: 'Bearer ' + c.token, 'x-job-fence': job.fence}, dispatcher: coordinatorAgent,
    signal: opts.signal ? AbortSignal.any([AbortSignal.timeout(BUILD_DOWNLOAD_TIMEOUT_MS), opts.signal]) : AbortSignal.timeout(BUILD_DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) throw Error(((await response.json().catch(() => ({}))) as any).error || 'Build download failed (' + response.status + ')');
  const limit = opts.maxBytes ?? Infinity;
  let size = 0;
  const out = fs.createWriteStream(destination, {flags: 'wx', mode: 0o600});
  try {
    for await (const chunk of response.body as any as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > limit) throw Error('Downloaded build exceeds the declared size');
      if (!out.write(chunk)) await new Promise<void>(resolve => out.once('drain', () => resolve()));
    }
    await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => e ? reject(e) : resolve()));
  } catch (e) {
    out.destroy();
    fs.rmSync(destination, {force: true});
    throw e;
  }
  return size;
}

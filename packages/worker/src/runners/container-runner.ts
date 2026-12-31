import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import {root} from '../config.ts';
import {run} from '../runtime.ts';
import {containerEngine, volume} from '../platform/container.ts';

export function pinnedImage(name: string): string | undefined {
  if (name === 'job') {
    try {
      const job = JSON.parse(fs.readFileSync(path.join(root, '.state/job-image.json'), 'utf8'));
      const source = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'Containerfile.job'))).digest('hex');
      return job.engine === containerEngine() && job.sourceSha256 === source && /^(?:sha256:)?[a-f0-9]{64}$/.test(job.image) ? job.image : undefined;
    } catch {
      return undefined;
    }
  }
  const pins = JSON.parse(fs.readFileSync(path.join(root, 'infra/images.lock.json'), 'utf8'));
  return pins[name]?.image;
}

/**
 * Run a command in a restricted container: read-only root, no capabilities, private tmpfs,
 * only the declared mounts (never `.secrets`), and no network unless explicitly requested.
 */
export async function runInContainer(opts: {image: string; command: string[]; mounts: {host: string; target: string; mode: 'ro' | 'rw'}[]; workdir: string; network?: 'none' | 'host' | 'default'; /** Share the loopback of a container from `startService`; nothing else is reachable. */ joinNetworkOf?: string; /** Docker only: run as the worker's user, so a job without capabilities can write to `rw` mounts. In rootless Podman root already is that user. */ hostUser?: boolean; readOnly?: boolean; pidsLimit?: number; tmpfsSize?: string; memory?: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string>}) {
  for (const m of opts.mounts) if (fs.realpathSync(m.host).split(path.sep).includes('.secrets')) throw Error('Secret directories cannot be mounted into job containers');
  // A named container with an init process: SIGTERM reaches the workload (not an ignoring PID 1), and an
  // aborted/timed-out job removes the container explicitly instead of trusting the client process to.
  const name = `testingagent-job-${crypto.randomBytes(6).toString('hex')}`;
  const args = [
    'run', '--rm', '--init', '--name', name,
    ...(opts.joinNetworkOf ? [`--network=container:${opts.joinNetworkOf}`] : opts.network === 'default' ? [] : [`--network=${opts.network ?? 'none'}`]),
    ...(opts.readOnly === false ? [] : ['--read-only']),
    ...(opts.hostUser && containerEngine() === 'docker' ? ['--user', `${process.getuid!()}:${process.getgid!()}`] : []),
    '--cap-drop=all', '--security-opt=no-new-privileges', `--pids-limit=${opts.pidsLimit ?? 128}`, `--memory=${opts.memory ?? '512m'}`,
    ...(opts.tmpfsSize === '' ? [] : ['--tmpfs', `/tmp:rw,size=${opts.tmpfsSize ?? '128m'}`]),
    ...opts.mounts.flatMap(m => ['-v', volume(m.host, m.target, m.mode)]),
    ...Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    '-w', opts.workdir, opts.image, ...opts.command,
  ];
  // `kill` then `rm -f` works on Podman and Docker and does not wait for a stop timeout.
  const destroy = async () => {
    await run(containerEngine(), ['kill', name], {timeout: 15000}).catch(() => {});
    await run(containerEngine(), ['rm', '-f', name], {timeout: 15000}).catch(() => {});
  };
  const remove = () => void destroy();
  opts.signal?.addEventListener('abort', remove, {once: true});
  const timer = setTimeout(remove, (opts.timeoutMs ?? 180000) + 1000);
  try {
    return await run(containerEngine(), args, {timeout: opts.timeoutMs ?? 180000, signal: opts.signal});
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', remove);
    if (opts.signal?.aborted) await destroy();
  }
}

/**
 * A throwaway service (a database) for one job, as restricted as a job container and without a network: only a container
 * started with `joinNetworkOf` reaches it. Its data lives in memory and is gone after `stop`.
 */
export async function startService(opts: {image: string; command: string[]; user: string; tmpfs: string[]; env?: Record<string, string>; memory?: string; signal?: AbortSignal}) {
  const name = `testingagent-service-${crypto.randomBytes(6).toString('hex')}`;
  const stop = async () => { await run(containerEngine(), ['rm', '-f', name], {timeout: 20000}).catch(() => {}); };
  const started = await run(containerEngine(), ['run', '-d', '--rm', '--name', name, '--network=none', '--read-only', '--user', opts.user, '--cap-drop=all', '--security-opt=no-new-privileges', '--pids-limit=128', `--memory=${opts.memory ?? '512m'}`,
    ...opts.tmpfs.flatMap(t => ['--tmpfs', t]), ...Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]), opts.image, ...opts.command], {timeout: 60000, signal: opts.signal});
  if (started.code !== 0) { await stop(); throw Error('The service container did not start: ' + started.stderr.slice(-300)); }
  return {name, stop};
}

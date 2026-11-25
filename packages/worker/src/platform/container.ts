import {spawnSync} from 'node:child_process';
import {findTool} from './tools.ts';
import fs from 'node:fs';
import path from 'node:path';
import {workerConfig} from '../config.ts';

let selinux: boolean | undefined;
/** SELinux relabel option only where SELinux is enforcing (Fedora); omitted on macOS/Ubuntu. */
export function selinuxEnforcing() {
  if (process.platform !== 'linux') return false;
  if (selinux === undefined) {
    try {
      selinux = fs.readFileSync('/sys/fs/selinux/enforce', 'utf8').trim() === '1';
    } catch {
      selinux = false;
    }
  }
  return selinux;
}
export function volume(host: string, target: string, mode: 'ro' | 'rw', shared = true) {
  const label = selinuxEnforcing() ? (shared ? ',z' : ',Z') : '';
  return `${host}:${target}:${mode}${label}`;
}
export function containerEngine() {
  return workerConfig.containerEngine;
}
export function rootlessSocket() {
  if (process.platform === 'darwin') {
    const machine = process.env.TESTINGAGENT_PODMAN_MACHINE;
    const inspect = spawnSync('podman', ['machine', 'inspect', '--format', '{{.ConnectionInfo.PodmanSocket.Path}}', ...(machine ? [machine] : [])],
      {encoding: 'utf8', timeout: 8000});
    const socket = inspect.stdout?.trim();
    return inspect.status === 0 && socket && path.isAbsolute(socket) ? socket : undefined;
  }
  if (process.platform === 'linux') {
    const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
    return path.join(runtimeDir, 'podman/podman.sock');
  }
  return undefined;
}

export function containerCompose() {
  const engine = containerEngine();
  if (spawnSync(engine, ['compose', 'version'], {stdio: 'ignore', timeout: 8000}).status === 0) return [engine, 'compose'];
  if (findTool('docker-compose') && (engine === 'docker' || containerEnv().DOCKER_HOST)) return ['docker-compose'];
  throw Error(`No Compose CLI available for ${engine}`);
}

export function containerEnv(): NodeJS.ProcessEnv {
  if (process.env.DOCKER_HOST) return {DOCKER_HOST: process.env.DOCKER_HOST};
  if (containerEngine() !== 'podman') return {};
  const socket = rootlessSocket();
  return socket ? {DOCKER_HOST: 'unix://' + socket} : {};
}

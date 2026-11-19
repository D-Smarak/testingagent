import fs from 'node:fs';
import path from 'node:path';
import {workerConfig} from '../config.ts';

let selinux: boolean | undefined;
/** SELinux relabel option only where SELinux is enforcing (Fedora); omitted on macOS/Ubuntu. */
export function selinuxEnforcing() {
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
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  return runtimeDir ? path.join(runtimeDir, 'podman/podman.sock') : undefined;
}

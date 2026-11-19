import fs from 'node:fs';
import {spawnSync} from 'node:child_process';

/** Portable (Linux + macOS) process identity check via POSIX `ps`, replacing /proc reads. */
export function processInfo(pid: number): {alive: boolean; zombie: boolean; command: string} {
  if (!Number.isInteger(pid) || pid <= 1) return {alive: false, zombie: false, command: ''};
  try {
    process.kill(pid, 0);
  } catch {
    return {alive: false, zombie: false, command: ''};
  }
  const r = spawnSync('ps', ['-o', 'stat=', '-o', 'command=', '-p', String(pid)], {encoding: 'utf8'});
  const line = (r.stdout || '').trim();
  if (!line) return {alive: false, zombie: false, command: ''};
  const [stat, ...rest] = line.split(/\s+/);
  return {alive: !stat.startsWith('Z'), zombie: stat.startsWith('Z'), command: rest.join(' ')};
}

/** True when `pid` is alive and its command line contains every expected fragment. */
export function isOwnProcess(pid: number, fragments: string[]) {
  const info = processInfo(pid);
  return info.alive && fragments.every(f => info.command.includes(f));
}

/** Working directory of a process: /proc on Linux, lsof elsewhere (macOS). Empty string when unknown. */
export function processCwd(pid: number): string {
  try {
    if (process.platform === 'linux') {
      return fs.realpathSync(`/proc/${pid}/cwd`);
    }
    const r = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {encoding: 'utf8'});
    return (r.stdout || '').split('\n').find(l => l.startsWith('n'))?.slice(1) ?? '';
  } catch {
    return '';
  }
}

import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {root, state} from './paths.ts';
import {env, run} from '../../worker/src/runtime.ts';
import {isOwnProcess, processCwd} from '../../worker/src/platform/process.ts';

/** Is the recorded PID still the TestingAgent process we started? (portable: ps + cwd lookup) */
export function alive(file: string) {
  try {
    const pid = Number(fs.readFileSync(path.join(state, file), 'utf8'));
    const name = file.replace(/\.pid$/, '');
    if (!['worker', 'coordinator'].includes(name))
      return isOwnProcess(pid, ['server.mjs']) && processCwd(pid) === path.join(state, 'pilots', name === 'pilot-web' ? 'web' : name);
    return isOwnProcess(pid, [name === 'worker' ? 'packages/worker/src/index.ts' : 'apps/coordinator/src/index.ts']) && processCwd(pid) === root;
  } catch {
    return false;
  }
}

export async function stop(name: string) {
  const file = name + '.pid';
  if (!alive(file)) return;
  const pid = Number(fs.readFileSync(path.join(state, file), 'utf8'));
  process.kill(-pid, 'SIGTERM');
  for (let i = 0; i < 80 && alive(file); i++) await new Promise(r => setTimeout(r, 100));
  if (alive(file)) process.kill(-pid, 'SIGKILL');
}

export function start(name: string, entry: string, extra: NodeJS.ProcessEnv = {}) {
  if (alive(name + '.pid')) return;
  fs.mkdirSync(path.join(state, 'logs'), {recursive: true});
  const out = fs.openSync(path.join(state, 'logs', name + '.log'), 'a');
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {cwd: root, env: env(extra), detached: true, stdio: ['ignore', out, out]});
  child.unref();
  fs.closeSync(out);
  fs.writeFileSync(path.join(state, name + '.pid'), String(child.pid));
}

export function startPilotWeb() {
  if (alive('pilot-web.pid')) return;
  const out = fs.openSync(path.join(state, 'logs/pilot-web.log'), 'a');
  const child = spawn(process.execPath, ['server.mjs'], {cwd: path.join(state, 'pilots/web'), env: env({PORT: '18500'}), detached: true, stdio: ['ignore', out, out]});
  child.unref();
  fs.closeSync(out);
  fs.writeFileSync(path.join(state, 'pilot-web.pid'), String(child.pid));
}

/** Like `checked`, for long commands: output appears while it runs, and the exit code is passed on. */
export async function attached(cmd: string, args: string[]) {
  const child = spawn(cmd, args, {cwd: root, stdio: 'inherit'});
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    process.exitCode = await new Promise<number>((resolve, reject) => child.once('error', reject).once('close', code => resolve(code ?? 1)));
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
export async function checked(cmd: string, args: string[], timeout = 300000) {
  const r = await run(cmd, args, {timeout});
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.code !== 0) throw Error(cmd + ' failed with code ' + r.code);
}

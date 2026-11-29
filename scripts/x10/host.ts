// W10 X8.1 — host probes for the proof packets. Read-only: versions, devices, memory, disk, processes, lanes.
// Device commands never run here except `adb devices -l` (read-only listing, the same call `device attach` makes).
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import {fileURLToPath} from 'node:url';
import type {PacketRun} from './evidence.ts';
import {parseAdbDevices, parseGrantRows, type AdbDevice, type DeviceGrantRow} from './policy.ts';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export async function gitSha(run: PacketRun): Promise<string | null> {
  const r = await run.sh('git', ['rev-parse', 'HEAD'], {cwd: repoRoot, timeoutMs: 10_000});
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function gitDirty(run: PacketRun): Promise<boolean | null> {
  const r = await run.sh('git', ['status', '--porcelain', '--untracked-files=no'], {cwd: repoRoot, timeoutMs: 10_000});
  return r.code === 0 ? r.stdout.trim().length > 0 : null;
}

export function siteMarker(): string | null {
  try { return fs.readFileSync(path.join(repoRoot, '.state/fleet/site'), 'utf8').trim() || null; } catch { return null; }
}

/** Resolve a tool: explicit env var, then PATH. Never a fixed SDK path. */
export function which(name: string, envVar?: string): string | null {
  const fromEnv = envVar ? process.env[envVar] : undefined;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

/** The adb the worker uses (worker config), else PATH. Lazy import: it loads the worker config. */
export async function adbPath(): Promise<string | null> {
  try {
    const {adb} = await import('../../packages/worker/src/runtime.ts');
    if (adb && fs.existsSync(adb)) return adb;
  } catch {}
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (sdk && fs.existsSync(path.join(sdk, 'platform-tools/adb'))) return path.join(sdk, 'platform-tools/adb');
  return which('adb');
}

export async function toolVersions(run: PacketRun): Promise<Record<string, string | null>> {
  const first = (s: string) => s.split('\n').map(l => l.trim()).find(Boolean)?.slice(0, 160) ?? null;
  const v = async (name: string, bin: string | null, args: string[]) => {
    if (!bin) return (run.tools[name] = null);
    const r = await run.sh(bin, args, {timeoutMs: 60_000});
    return (run.tools[name] = r.code === 0 ? first(r.stdout || r.stderr) : null);
  };
  run.tools.node = process.version;
  await v('git', which('git'), ['--version']);
  await v('flutter', which('flutter', 'TA_X10_FLUTTER'), ['--version', '--suppress-analytics']);
  await v('adb', await adbPath(), ['version']);
  await v('xcodebuild', process.platform === 'darwin' ? which('xcodebuild') : null, ['-version']);
  await v('ffmpeg', which('ffmpeg'), ['-version']);
  await v('java', which('java'), ['-version']);
  return run.tools;
}

export async function adbDevices(run: PacketRun): Promise<{devices: AdbDevice[]; error?: string}> {
  const adb = await adbPath();
  if (!adb) return {devices: [], error: 'adb not found (worker configure --android-sdk, ANDROID_HOME or PATH)'};
  const r = await run.sh(adb, ['devices', '-l'], {timeoutMs: 20_000});
  if (r.code !== 0) return {devices: [], error: 'adb devices failed: ' + r.stderr.slice(0, 200)};
  return {devices: parseAdbDevices(r.stdout)};
}

/** Available memory, the same measure the AVD boot guard uses. */
export async function availableMemory(): Promise<number> {
  try {
    const {availableMemoryBytes} = await import('../../packages/worker/src/platform/memory.ts');
    return availableMemoryBytes();
  } catch {
    return os.freemem();
  }
}

export function freeDiskBytes(dir = repoRoot): number {
  const s = fs.statfsSync(dir);
  return s.bavail * s.bsize;
}

/** Is a TestingAgent worker running on this host? Direct packets never share a device with a leasing worker. */
export async function workerProcesses(run: PacketRun): Promise<string[]> {
  const r = await run.sh('ps', ['-axo', 'pid=,command='], {timeoutMs: 10_000});
  if (r.code !== 0) return [];
  return r.stdout.split('\n').filter(l => /packages\/worker\/src\/index\.ts/.test(l) && !/\bps\b/.test(l)).map(l => l.trim().split(/\s+/)[0]);
}

/** Per-device Android grants from the coordinator (operator CLI auth) or an exported `device list --json` file. */
export async function deviceGrants(opts: {grantsFile?: string; live: boolean}): Promise<{rows: DeviceGrantRow[]; source: string} | {error: string}> {
  if (opts.grantsFile) {
    try { return {rows: parseGrantRows(JSON.parse(fs.readFileSync(opts.grantsFile, 'utf8'))), source: 'file:' + path.basename(opts.grantsFile)}; } catch (e: any) { return {error: 'grants file unreadable: ' + String(e?.message ?? e).slice(0, 160)}; }
  }
  if (!opts.live) return {error: 'dry run: the coordinator is not queried'};
  try {
    const {adminApi, server} = await import('../../packages/cli/src/api.ts');
    return {rows: parseGrantRows(await adminApi('/devices')), source: 'coordinator:' + new URL(server).host};
  } catch (e: any) {
    return {error: String(e?.message ?? e).slice(0, 200)};
  }
}

/** Does a loopback TLS listener answer on `port`? (`local` lane 8443, `qa-clone` forward 9443.) Returns the cert sha256. */
export function loopbackTls(port: number, timeoutMs = 4000): Promise<{ok: boolean; reason?: string}> {
  return new Promise(resolve => {
    const socket = tls.connect({host: '127.0.0.1', port, rejectUnauthorized: false, servername: 'localhost'});
    socket.setTimeout(timeoutMs, () => { socket.destroy(); resolve({ok: false, reason: 'timeout'}); });
    socket.once('error', e => resolve({ok: false, reason: (e as any).code ?? e.message}));
    socket.once('secureConnect', () => { socket.destroy(); resolve({ok: true}); });
  });
}

export function portFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

/** A model sign-in for the plain-agent and AI arms: presence only, never contents. */
export function modelSignIn(): {claude: boolean; codex: boolean} {
  const home = os.homedir();
  const exists = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  return {claude: exists(path.join(home, '.config/testingagent/claude-oauth-token')), codex: exists(path.join(home, '.codex/auth.json'))};
}

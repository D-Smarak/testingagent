import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {adb, root, run, sdk} from '../runtime.ts';
import {workerConfig} from '../config.ts';
import {availableMemoryBytes} from '../platform/memory.ts';

/**
 * Tier 2: TestingAgent-owned Android Virtual Devices (A5). Only `ta-*` AVDs are created, started or stopped; one runs
 * at a time by default (memory; several only on mac-lab, D-36). Profiles map onto the Tier 1 device-profile ids so findings line up across tiers. The system
 * image matches the host architecture and uses the owner-approved Google APIs Android 35 profile.
 */
export function avdSystemImage(arch = process.arch) {
  if (arch !== 'arm64' && arch !== 'x64') throw Error('Unsupported AVD host architecture: ' + arch);
  return 'system-images;android-35;google_apis;' + (arch === 'arm64' ? 'arm64-v8a' : 'x86_64');
}
const avdGpu = () => process.env.TESTINGAGENT_AVD_GPU || (process.platform === 'darwin' ? 'host' : 'guest');
export const AVD_PROFILES: Record<string, {device: string; profile: string; width?: number; height?: number; density?: number}> = {
  'ta-small-phone': {device: 'small_phone', profile: 'small-phone-360', width: 720, height: 1280, density: 320},
  'ta-large-phone': {device: 'pixel_9_pro_xl', profile: 'large-phone-430', width: 1290, height: 2796, density: 480},
  'ta-foldable': {device: 'pixel_fold', profile: 'duo-unfolded'},
  'ta-tablet': {device: 'pixel_tablet', profile: 'ipad-11-landscape'},
};
const NAME = /^ta-[a-z0-9-]{1,40}$/;
const avdHome = () => process.env.ANDROID_AVD_HOME || path.join(os.homedir(), '.android/avd');
const tool = (...p: string[]) => path.join(sdk, ...p);

/** Owner floor (D-33): 2 GiB available before every boot. The environment may raise it, never lower it. */
export const AVD_MIN_FREE_MIB = 2048;
export const AVD_MAX_RUNNING_CEILING = 4;
export const AVD_FIRST_PORT = 5554;
export const AVD_LAST_PORT = 5584;

export function avdMemoryGate(availableBytes: number, requestedMinimum?: string) {
  const configured = Number(requestedMinimum);
  const needMiB = Number.isFinite(configured) ? Math.max(AVD_MIN_FREE_MIB, Math.ceil(configured)) : AVD_MIN_FREE_MIB;
  const freeMiB = Math.floor(availableBytes / 1024 ** 2);
  return {freeMiB, needMiB, allowed: Number.isFinite(freeMiB) && freeMiB >= needMiB};
}

/** How many AVDs may run at once. Default 1; more only on mac-lab (D-36), capped at 4; bad values fall back to 1. */
export function avdMaxRunning(site: string | undefined, requested?: string) {
  const n = Math.floor(Number(requested));
  const wanted = Number.isFinite(n) && n >= 1 ? Math.min(n, AVD_MAX_RUNNING_CEILING) : 1;
  return {max: site === 'mac-lab' ? wanted : 1, wanted, site};
}

export function avdRunningRefusal(running: string[], site: string | undefined, requested?: string) {
  const {max, wanted} = avdMaxRunning(site, requested);
  if (running.length < max) return undefined;
  const base = `Another emulator is running (${running.join(', ')}); stop it first`;
  if (wanted > 1 && max === 1)
    return `${base}. More than one AVD at a time is allowed only on site mac-lab (D-36); this site is ${site ?? 'unset'}`;
  return base + (max > 1 ? ` (limit ${max} running)` : '');
}

export function validAvdPort(port: number) {
  return Number.isInteger(port) && port >= AVD_FIRST_PORT && port <= AVD_LAST_PORT && port % 2 === 0;
}

/** Console port of an adb serial `emulator-<port>`. */
export const serialPort = (serial: string) => Number(serial.replace('emulator-', ''));

/** Requested port (must be free) or the first free even port in 5554-5584. `used` holds ports taken by running emulators or listeners. */
export function chooseAvdPort(used: Set<number>, requested?: number) {
  if (requested !== undefined) {
    if (!validAvdPort(requested)) throw Error(`AVD port must be an even number from ${AVD_FIRST_PORT} to ${AVD_LAST_PORT}, got ${requested}`);
    if (used.has(requested) || used.has(requested + 1)) throw Error(`Port ${requested} is already in use; pick another`);
    return requested;
  }
  for (let p = AVD_FIRST_PORT; p <= AVD_LAST_PORT; p += 2) if (!used.has(p) && !used.has(p + 1)) return p;
  throw Error('No free emulator port left in 5554-5584');
}

const listening = (port: number) => new Promise<boolean>(resolve => {
  const server = net.createServer();
  server.once('error', () => resolve(true));
  server.listen(port, '127.0.0.1', () => server.close(() => resolve(false)));
});

async function usedPorts(running: Map<string, string>) {
  const used = new Set<number>();
  for (const serial of running.values()) { const p = serialPort(serial); used.add(p); used.add(p + 1); }
  for (let p = AVD_FIRST_PORT; p <= AVD_LAST_PORT + 1; p++) if (!used.has(p) && await listening(p)) used.add(p);
  return used;
}

export function parseAvdName(consoleOutput: string) {
  const name = consoleOutput.split('\n', 1)[0].trim();
  return /^[A-Za-z0-9._-]{1,60}$/.test(name) ? name : undefined;
}

export async function avdList() {
  const r = await run(tool('emulator/emulator'), ['-list-avds'], {timeout: 20000});
  const running = await runningAvds();
  return r.stdout.split('\n').map(s => s.trim()).filter(n => NAME.test(n)).map(name => ({name, profile: AVD_PROFILES[name]?.profile ?? null, serial: running.get(name) ?? null}));
}

/** Running emulators: serial → AVD name (read-only console query). */
export async function runningAvds() {
  const devices = await run(adb, ['devices'], {timeout: 5000});
  const out = new Map<string, string>();
  for (const serial of devices.stdout.split('\n').map(l => l.split(/\s/)[0]).filter(s => /^emulator-\d+$/.test(s))) {
    const r = await run(adb, ['-s', serial, 'emu', 'avd', 'name'], {timeout: 5000});
    const name = parseAvdName(r.stdout);
    if (r.code === 0 && name) out.set(name, serial);
  }
  return out;
}

/** `profile` is a built-in profile name; `name` (optional, `ta-<suffix>`) lets two AVDs share a profile. */
export async function avdCreate(profile: string, name = profile) {
  const spec = AVD_PROFILES[profile];
  if (!NAME.test(profile) || !spec) throw Error(`Unknown AVD profile ${profile}; choose one of ${Object.keys(AVD_PROFILES).join(', ')}`);
  if (!NAME.test(name)) throw Error(`AVD name ${name} must match ^ta-[a-z0-9-]{1,40}$`);
  const image = avdSystemImage();
  if (!fs.existsSync(tool(...image.split(';')))) throw Error('System image missing: sdkmanager "' + image + '"');
  if ((await avdList()).some(a => a.name === name)) return {name, created: false};
  const r = await run(tool('cmdline-tools/latest/bin/avdmanager'), ['create', 'avd', '-n', name, '-k', image, '-d', spec.device], {timeout: 120000});
  if (r.code) throw Error('avdmanager failed: ' + (r.stdout + r.stderr).slice(-300));
  const ini = path.join(avdHome(), name + '.avd', 'config.ini');
  const overrides: Record<string, string> = {'hw.keyboard': 'no', 'hw.ramSize': '2048', 'disk.dataPartition.size': '6G', 'hw.gpu.enabled': 'yes', 'hw.gpu.mode': avdGpu(), 'showDeviceFrame': 'no'};
  if (spec.width) Object.assign(overrides, {'hw.lcd.width': String(spec.width), 'hw.lcd.height': String(spec.height), 'hw.lcd.density': String(spec.density)});
  const lines = fs.readFileSync(ini, 'utf8').split('\n').filter(l => !Object.keys(overrides).some(k => l.startsWith(k + '=')));
  fs.writeFileSync(ini, [...lines.filter(Boolean), ...Object.entries(overrides).map(([k, v]) => `${k}=${v}`)].join('\n') + '\n');
  return {name, created: true};
}

export const avdPidFile = (name: string) => path.join(os.tmpdir(), `testingagent-${name}.pid`);
/** Pid of the emulator process a previous `avdStart` spawned for this AVD, when that process is still alive (booting or running). */
export function avdBootingPid(name: string): number | undefined {
  try {
    const pid = Number(fs.readFileSync(avdPidFile(name), 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    process.kill(pid, 0);
    return pid;
  } catch { return undefined; }
}

/** Headless boot on its own console/adb port pair. Refuses beyond the allowed number of running AVDs (default 1; see avdMaxRunning). */
export async function avdStart(name: string, timeoutMs = 360_000, port?: number) {
  if (!NAME.test(name)) throw Error('Only ta-* AVDs can be started');
  const running = await runningAvds();
  if (running.has(name)) return {name, serial: running.get(name)!, alreadyRunning: true};
  // An emulator needs its guest RAM plus QEMU overhead. Booting it into a nearly full machine triggered a global OOM
  // that killed the owner's desktop session (2026-11-21), so a large margin must be free first.
  const {needMiB, freeMiB, allowed} = avdMemoryGate(availableMemoryBytes(), process.env.TESTINGAGENT_AVD_MIN_FREE_MIB);
  if (!allowed) throw Error(`Refusing to boot ${name}: ${freeMiB} MiB available, ${needMiB} MiB required (guest 2048 MiB + QEMU + host margin)`);
  const refusal = avdRunningRefusal([...running.keys()], process.env.TESTINGAGENT_SITE || workerConfig.site, process.env.TESTINGAGENT_AVD_MAX_RUNNING);
  if (refusal) throw Error(refusal);
  const consolePort = chooseAvdPort(await usedPorts(running), port);
  // The same AVD name may not be booted twice, even while the first boot is not yet visible to adb.
  const pidFile = avdPidFile(name);
  if (avdBootingPid(name)) throw Error(`${name} is already booting; wait or stop it`);
  const log = fs.openSync(path.join(os.tmpdir(), `testingagent-${name}.log`), 'a');
  // Through oom-first.py: under memory pressure the emulator is killed before the owner's desktop applications.
  const child = spawn('python3', [path.join(root, 'scripts/oom-first.py'), tool('emulator/emulator'), '-avd', name, '-port', String(consolePort), '-no-window', '-no-audio', '-no-boot-anim', '-no-snapshot', '-gpu', avdGpu(), '-memory', '2048'],
    {detached: true, stdio: ['ignore', log, log], env: {...process.env, ANDROID_SDK_ROOT: sdk, ANDROID_HOME: sdk}});
  child.unref();
  if (child.pid) fs.writeFileSync(pidFile, String(child.pid));
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await new Promise(r => setTimeout(r, 5000));
    const serial = (await runningAvds()).get(name);
    if (!serial) continue;
    const boot = await run(adb, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], {timeout: 10000});
    if (boot.stdout.trim() === '1') return {name, serial, port: consolePort, alreadyRunning: false, pid: child.pid};
  }
  throw Error(`AVD ${name} did not finish booting within ${Math.round(timeoutMs / 1000)} s`);
}

export async function avdStop(name: string) {
  if (!NAME.test(name)) throw Error('Only ta-* AVDs can be stopped');
  const serial = (await runningAvds()).get(name);
  if (!serial) return {name, stopped: false};
  const r = await run(adb, ['-s', serial, 'emu', 'kill'], {timeout: 20000});
  return {name, serial, stopped: r.code === 0};
}

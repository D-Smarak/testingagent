import {adb, run} from '../runtime.ts';
import {ADB_TEXT, ANDROID_RUNTIME_PERMISSIONS, assertAllowlistedPackage} from '../../../contracts/src/index.ts';
import type {LeaseGuard} from '../lease.ts';
import {checkAvdDisplayCommand, verifyTaAvd} from './avd-display.ts';
import {adbSocketShell} from './adb-socket.ts';

/**
 * Every adb side effect goes through this allowlist, scoped to one device and one package.
 * Global device changes (settings, wm, svc, reboot, logcat clearing, other packages) are refused.
 */
const LOGCAT_TAG = /^[A-Za-z0-9_.-]{1,64}(?::[VDIWEFS*])?$/;
const LOGCAT_FORMATS = new Set(['epoch', 'time', 'brief']);
const COMPONENT_ACTIVITY = /^[A-Za-z0-9_.]{1,160}$/;
const TCP = /^tcp:\d{2,5}$/;
const point = (v: string) => /^\d{1,5}$/.test(v);
/** `input text` argument as the device shell receives it: shell-inert ASCII, spaces encoded as `%s`. */
const ENCODED_TEXT = /^(?:[A-Za-z0-9@._+,:=\/-]|%s){1,512}$/;
const ATRACE_CATEGORIES = new Set(['gfx', 'view', 'input', 'sched', 'freq']);
const hierarchyDump = (args: string[]) => args.length === 5 &&
  args[0] === 'shell' && args[1] === '-tt' && args[2] === 'uiautomator' && args[3] === 'dump' && args[4] === '/dev/tty';

/**
 * Which approved commands may go over the ADB smart socket. `uiautomator dump /dev/tty` needs a terminal: over the raw
 * socket shell it prints only "dumped to: /dev/tty" and no XML, so the uiautomator fallback saw no control at all
 * (first staging run, 2026-12-05). It stays on the `adb shell -tt` subprocess.
 */
export const socketEligible = (args: string[]): boolean => args[0] === 'shell' && !hierarchyDump(args);

export function checkAdbCommand(args: string[], pkg: string | null): void {
  const deny = (why: string) => {
    throw Object.assign(Error(`Device command refused (${why}): ${args.slice(0, 6).join(' ')}`), {deviceCommandRefused: true});
  };
  const [a0, a1, a2, a3] = args;
  const own = (value: string | undefined) => !!pkg && value === pkg;
  const ownTest = (value: string | undefined) => !!pkg && value === pkg + '.test';
  const ownComponent = (value: string | undefined) => {
    if (!pkg || !value || !value.startsWith(pkg + '/')) return false;
    const suffix = value.slice(pkg.length + 1);
    return COMPONENT_ACTIVITY.test(suffix);
  };
  if (args.length === 1 && a0 === 'get-state') return;
  if (args.length === 3 && a0 === 'emu' && a1 === 'avd' && a2 === 'name') return;
  if (a0 === 'exec-out' && a1 === 'screencap' && a2 === '-p' && args.length === 3) return;
  if (a0 === 'logcat') {
    if (!pkg) deny('logcat requires a granted package');
    let hasDump = false;
    let hasPid = false;
    let inFilters = false;
    for (let i = 1; i < args.length; i++) {
      const tok = args[i];
      if (inFilters) {
        if (!LOGCAT_TAG.test(tok)) deny('unsafe logcat filter spec');
        continue;
      }
      if (tok === '-d') {
        hasDump = true;
      } else if (/^--pid=\d{1,10}$/.test(tok)) {
        hasPid = true;
      } else if (tok === '-v') {
        const fmt = args[++i];
        if (!fmt || !LOGCAT_FORMATS.has(fmt)) deny('logcat format not allowlisted');
      } else if (tok === '-t') {
        const count = args[++i];
        if (!count || !/^\d{1,5}$/.test(count) || Number(count) < 1 || Number(count) > 20_000) deny('logcat tail count not allowlisted');
      } else if (tok === '-s') {
        inFilters = true;
        if (i + 1 >= args.length) deny('logcat -s requires at least one tag filter');
      } else {
        deny('logcat flag not allowlisted');
      }
    }
    if (!hasDump) deny('logcat must be a bounded dump');
    if (!hasPid) deny('logcat must be scoped with --pid=<pid>');
    return;
  }
  if (a0 === 'reverse') {
    if (args.length === 2 && a1 === '--list') return;
    if (args.length === 4 && a1 === '--no-rebind' && TCP.test(a2) && TCP.test(a3)) return;
    if (args.length === 3 && TCP.test(a1) && TCP.test(a2)) return;
    if (args.length === 3 && a1 === '--remove' && TCP.test(a2)) return;
    deny('only explicit tcp reverse mappings may be added or removed');
  }
  if (a0 === 'forward') {
    // Host → device port mappings for the app's own Dart VM service (debug/profile builds). Never removes others' mappings.
    if (args.length === 2 && a1 === '--list') return;
    if (pkg && args.length === 4 && a1 === '--no-rebind' && TCP.test(a2) && TCP.test(a3)) return;
    if (pkg && args.length === 3 && a1 === '--remove' && TCP.test(a2)) return;
    deny('only explicit tcp forward mappings may be added or removed');
  }
  if (a0 === 'install') {
    // `--abi arm64-v8a` (exact pair) lets an ARM-only Flutter build run through an x86_64 emulator's ARM translation.
    const flags = args.slice(1, -1).join(' ').replace(/(^| )--abi arm64-v8a( |$)/, ' ').trim().split(' ').filter(Boolean);
    if (args.length >= 2 && flags.every(f => ['-r', '-t', '-g'].includes(f)) && args.at(-1)!.endsWith('.apk')) return;
    deny('install flags');
  }
  if (a0 === 'shell') {
    if (a1 === 'getprop' && a2 === 'ro.product.cpu.abi' && args.length === 3) return;
    if (a1 === 'dumpsys' && ['battery', 'input_method'].includes(a2) && args.length === 3) return;
    if (a1 === 'dumpsys' && a2 === 'activity' && a3 === 'activities' && args.length === 4) return;
    if (a1 === 'dumpsys' && a2 === 'window' && (args.length === 3 || (args.length === 4 && ['displays', 'windows'].includes(a3)))) return;
    if (a1 === 'dumpsys' && a2 === 'gfxinfo' && own(a3) && (args.length === 4 || (args.length === 5 && ['reset', 'framestats'].includes(args[4])))) return;
    if (a1 === 'dumpsys' && a2 === 'meminfo' && own(a3) && args.length === 4) return;
    if (a1 === 'pidof' && own(a2) && args.length === 3) return;
    if (a1 === 'date' && (args.length === 2 || (args.length === 3 && a2 === '+%s'))) return;
    if (a1 === 'am' && a2 === 'start' && (
      (a3 === '-n' && args.length === 5 && ownComponent(args[4])) ||
      (a3 === '--activity-clear-task' && args[4] === '-n' && args.length === 6 && ownComponent(args[5]))
    )) return;
    if (a1 === 'am' && a2 === 'start' && a3 === '-a' && args.length === 9 &&
        args[4] === 'android.intent.action.VIEW' && args[5] === '-d' && /^[a-z0-9:/._-]+$/i.test(args[6]) &&
        args[7] === '-p' && own(args[8])) return;
    if (a1 === 'am' && a2 === 'force-stop' && own(a3) && args.length === 4) return;
    if (a1 === 'pm' && a2 === 'clear' && own(a3) && args.length === 4) return;
    // Runtime permission state of the granted package only, from an exact list (never development/signature permissions).
    if (a1 === 'pm' && (a2 === 'grant' || a2 === 'revoke') && own(a3) && args.length === 5 && ANDROID_RUNTIME_PERMISSIONS.includes(args[4])) return;
    if (a1 === 'pm' && a2 === 'path' && ownTest(a3) && args.length === 4) return;
    if (a1 === 'which' && a2 === 'perfetto' && args.length === 3) return;
    // M7: read-only emulator identity props (AVD display overrides re-verify identity before every command).
    if (a1 === 'getprop' && args.length === 3 && ['ro.boot.qemu', 'ro.kernel.qemu'].includes(a2)) return;
    if (a1 === 'atrace' && a2 === '--list_categories' && args.length === 3) return;
    if (a1 === 'atrace' && a2 === '-t' && args.length >= 9 && args.length <= 13 &&
        /^(?:[1-9]|10)$/.test(a3 ?? '') && args[4] === '-b' && /^\d{4,5}$/.test(args[5] ?? '') &&
        Number(args[5]) >= 1024 && Number(args[5]) <= 16384 &&
        args[6] === '-a' && own(args[7]) && args.slice(8).every(c => ATRACE_CATEGORIES.has(c))) return;
    if (a1 === 'am' && a2 === 'instrument' && a3 === '-w' && pkg && args.length >= 5 && args.length <= 29) {
      const component = args.at(-1)!;
      const parts = component.split('/');
      const middle = args.slice(4, -1);
      if (parts.length === 2 && ownTest(parts[0]) && /^[A-Za-z0-9_.]{3,160}$/.test(parts[1]) && middle.length % 3 === 0) {
        let extrasOk = true;
        for (let i = 0; i < middle.length; i += 3) {
          if (middle[i] !== '-e' || !/^[A-Za-z0-9_.-]{1,64}$/.test(middle[i + 1]) || !/^[A-Za-z0-9_./:-]{1,200}$/.test(middle[i + 2])) {
            extrasOk = false;
            break;
          }
        }
        if (extrasOk) return;
      }
    }
    if (a1 === 'cmd' && a2 === 'package' && a3 === 'resolve-activity' && args.length === 8 && args[4] === '--brief' && args[5] === '-c' && args[6] === 'android.intent.category.LAUNCHER' && own(args[7])) return;
    if (pkg && hierarchyDump(args)) return;
    if (pkg && a1 === 'input') {
      if (a2 === 'keyevent' && args.length === 4 && ['KEYCODE_BACK', 'KEYCODE_ENTER', 'KEYCODE_TAB', 'KEYCODE_SEARCH'].includes(a3)) return;
      if (a2 === 'tap' && args.length === 5 && args.slice(3).every(point)) return;
      if (a2 === 'swipe' && args.length === 8 && args.slice(3, 7).every(point) && ['350', '650', '750'].includes(args[7])) return;
      if (a2 === 'text' && args.length === 4 && ENCODED_TEXT.test(a3)) return;
    }
    deny('shell command not allowlisted');
  }
  deny('command not allowlisted');
}

/** Reads an APK's manifest package. Replaceable in tests; resolved lazily to avoid an import cycle with the install engine. */
export const apkPackageReader = {
  read: async (file: string, signal?: AbortSignal): Promise<string | undefined> => (await import('../engines/install.ts')).apkPackage(file, signal),
};

/**
 * Commands that change device or app state. After any of them the cached foreground verification is discarded, so the
 * next read-only observation re-verifies with `dumpsys` (a tap may have opened another app).
 */
const mutating = (args: string[]) => args[0] === 'install' || (args[0] === 'shell' && ['input', 'am', 'pm'].includes(args[1]));

/**
 * M9 transport selection: `socket` (ADB server smart socket; default since experiment m9.9a.transport.adb-socket.v2:
 * observe p50 434 → 159 ms, actions 513 → 164 ms, 0 errors in 901 calls on ta-small-phone) or `subprocess` (the M8 `adb`
 * CLI via process-supervisor; set TESTINGAGENT_ADB_TRANSPORT=subprocess). Socket transport errors fall back to the CLI.
 */
export type AdbTransport = 'subprocess' | 'socket';
export function defaultAdbTransport(): AdbTransport {
  return process.env.TESTINGAGENT_ADB_TRANSPORT === 'subprocess' ? 'subprocess' : 'socket';
}

export class DeviceBroker {
  readonly pkg: string | null;
  /** Monotonic time of the last successful `assertForeground()` with no mutating command since (0 = not verified). */
  private foregroundVerifiedAt = 0;
  readonly transport: AdbTransport;
  /** Transport counters for the A/B benchmark (socket fallbacks are disconnects/errors of arm B). */
  readonly stats = {socketCalls: 0, socketFallbacks: 0, subprocessCalls: 0, foregroundChecks: 0, foregroundCacheHits: 0};
  constructor(readonly serial: string, pkg: string | null, private readonly guard?: LeaseGuard, private readonly signal?: AbortSignal,
    opts: {transport?: AdbTransport} = {}) {
    this.pkg = pkg === null ? null : assertAllowlistedPackage(pkg);
    this.transport = opts.transport ?? defaultAdbTransport();
  }
  /**
   * Run an allowlisted command. The allowlist, lease, abort and foreground/focused-window checks run first regardless of
   * transport; `socket` only changes how an already-approved `shell` command reaches the device (same argv join as the
   * `adb` CLI, so the device shell sees byte-identical input). Non-shell commands always use the `adb` CLI.
   */
  async adb(args: string[], opts: {timeout?: number} = {}) {
    checkAdbCommand(args, this.pkg);
    if (args[0] === 'emu' && !/^emulator-\d+$/.test(this.serial))
      throw Object.assign(Error('Emulator control refused for a non-emulator serial'), {policyBlocked: true});
    this.guard?.assertValid();
    if (this.signal?.aborted) throw Error('Job aborted');
    if (args[0] === 'install') {
      // The allowlist above checks flags only; the APK itself must declare the broker's granted package.
      const declared = this.pkg ? await apkPackageReader.read(args.at(-1)!, this.signal) : undefined;
      if (!this.pkg || declared !== this.pkg) {
        throw Object.assign(Error(`Device command refused (APK package ${declared ?? 'unknown'} is not the granted package)`), {deviceCommandRefused: true, policyBlocked: true});
      }
      this.guard?.assertValid();
    }
    if (hierarchyDump(args) || (args[0] === 'shell' && args[1] === 'input')) {
      await this.assertForeground();
      // All input actions must target a focused window owned by the granted package (prevents interacting with
      // notification shades, incoming-call overlays, or system dialogs on physical devices).
      if (args[0] === 'shell' && args[1] === 'input') {
        const allowIme = args[2] === 'keyevent' && args[3] === 'KEYCODE_BACK';
        await this.assertFocusedWindow({allowIme});
      }
      this.guard?.assertValid();
      this.signal?.throwIfAborted();
    }
    if (mutating(args)) this.foregroundVerifiedAt = 0;
    try {
      return await this.exec(args, opts.timeout ?? 15000);
    } finally {
      if (mutating(args)) this.foregroundVerifiedAt = 0;
    }
  }
  private async exec(args: string[], timeout: number) {
    if (this.transport === 'socket' && socketEligible(args)) {
      this.stats.socketCalls++;
      try {
        return await adbSocketShell(this.serial, args.slice(1), {timeoutMs: timeout, signal: this.signal});
      } catch (e: any) {
        // Only a transport failure falls back (server not running, connection reset); a device FAIL is a real result.
        if (!e?.adbTransportError || this.signal?.aborted) throw e;
        this.stats.socketFallbacks++;
      }
    }
    this.stats.subprocessCalls++;
    return run(adb, ['-s', this.serial, ...args], {timeout, signal: this.signal});
  }
  /**
   * M9 read-only observation gate: reuse a foreground verification younger than `ttlMs` (default 750 ms) when no mutating
   * command ran since; otherwise verify again. Mutating commands never use this: `adb()` re-verifies before every input.
   */
  async assertForegroundFresh(ttlMs = 750) {
    if (this.foregroundVerifiedAt && performance.now() - this.foregroundVerifiedAt < ttlMs) {
      this.stats.foregroundCacheHits++;
      return;
    }
    await this.assertForeground();
  }
  /** Discard the cached foreground verification (unexpected route, app error, window change, lifecycle not resumed). */
  invalidateForeground() {
    this.foregroundVerifiedAt = 0;
  }
  /** Resolve the foreground app PID and sample only that process. No externally supplied PID or command. */
  async sampleCpu() {
    if (!this.pkg) throw Error('No package bound to this broker');
    await this.assertForeground();
    const found = await this.adb(['shell', 'pidof', this.pkg], {timeout: 5000});
    const pids = found.stdout.trim().split(/\s+/).filter(p => /^\d{1,10}$/.test(p));
    const pid = pids[0];
    if (found.code !== 0 || !pid) return undefined;
    this.guard?.assertValid();
    this.signal?.throwIfAborted();
    const result = await run(adb, ['-s', this.serial, 'shell', 'top', '-b', '-n', '2', '-d', '1', '-p', pid],
      {timeout: 5000, signal: this.signal});
    const verified = await this.adb(['shell', 'pidof', this.pkg], {timeout: 5000});
    const verifiedPids = verified.stdout.trim().split(/\s+/).filter(p => /^\d{1,10}$/.test(p));
    return result.code === 0 && verified.code === 0 && verifiedPids.includes(pid) ? {pid, output: result.stdout} : undefined;
  }
  async assertForeground() {
    this.foregroundVerifiedAt = 0;
    this.stats.foregroundChecks++;
    const startedAt = performance.now();
    const result = await this.adb(['shell', 'dumpsys', 'activity', 'activities'], {timeout: 5000});
    const packages = [...result.stdout.matchAll(/\b(?:topResumedActivity|mResumedActivity)\s*[:=]\s*ActivityRecord\{[^\r\n]*?\bu\d+\s+([\w.]+)\//g)].map(match => match[1]);
    if (!this.pkg || result.code !== 0 || packages.length === 0 || packages.some(pkg => pkg !== this.pkg)) {
      throw Object.assign(Error('The granted Android package is not the only resumed app'), {policyBlocked: true});
    }
    // The verification is as old as the moment the dump was requested, not when it returned.
    this.foregroundVerifiedAt = startedAt;
  }
  async assertFocusedWindow(opts: {allowIme?: boolean} = {}) {
    // Android 15 reports focus under `displays`; older releases (common on team phones) under `windows`.
    let focused: {pkg?: string; raw: string}[] = [];
    for (const section of ['displays', 'windows']) {
      const result = await this.adb(['shell', 'dumpsys', 'window', section], {timeout: 5000});
      // Every focus line must name an activity window of the granted package; `null`, the shade or a system dialog fail closed.
      if (result.code === 0) {
        focused = [...result.stdout.matchAll(/\bmCurrentFocus=([^\r\n]*)/g)].map(match => ({
          raw: match[1],
          pkg: /^Window\{[^}]*?\bu\d+\s+([\w.]+)\/[^}]*\}/.exec(match[1])?.[1],
        }));
      }
      if (focused.length) break;
    }
    const isOk = (item: {pkg?: string; raw: string}) =>
      item.pkg === this.pkg || (!!opts.allowIme && /\bInputMethod\b/.test(item.raw));
    if (!this.pkg || focused.length === 0 || focused.some(item => !isOk(item))) {
      throw Object.assign(Error('The granted Android package does not own the focused window'), {policyBlocked: true});
    }
  }
  /** Type ASCII into the app's focused field. Anything else (Unicode, shell-active ASCII) needs the in-app Flutter bridge. */
  async inputText(text: string) {
    if (!ADB_TEXT.test(text)) throw Object.assign(Error('Text is not adb-safe ASCII; use the in-app Unicode bridge'), {deviceCommandRefused: true});
    const result = await this.adb(['shell', 'input', 'text', text.replaceAll(' ', '%s')]);
    if (result.code) throw Error('Android text input failed');
  }
  /** Grant or revoke one runtime permission of the granted package. A permission the app never declared is reported, not an error. */
  async setPermission(permission: string, grant: boolean): Promise<'granted' | 'revoked' | 'not-requested'> {
    if (!this.pkg) throw Error('No package bound to this broker');
    const result = await this.adb(['shell', 'pm', grant ? 'grant' : 'revoke', this.pkg, permission]);
    const output = result.stdout + result.stderr;
    if (/has not requested permission|Unknown permission/i.test(output)) return 'not-requested';
    if (result.code || /Exception|Error:/.test(output)) throw Error(`Could not ${grant ? 'grant' : 'revoke'} ${permission}`);
    return grant ? 'granted' : 'revoked';
  }
  /** Map a free loopback host port to a device port announced by the app itself; returns the host port. */
  async forward(devicePort: number, hostPort: number) {
    if (!this.pkg) throw Error('No package bound to this broker');
    const result = await this.adb(['forward', '--no-rebind', 'tcp:' + hostPort, 'tcp:' + devicePort]);
    if (result.code) throw Error('Could not forward the app port');
    return hostPort;
  }
  /**
   * M7: the ONLY path for AVD-global display settings (font scale, night mode). Exact commands only
   * (`checkAvdDisplayCommand`), and `ta-*` AVD identity is re-verified before every command; physical phones and foreign
   * emulators are refused with `policyBlocked`. `checkAdbCommand` above still refuses these commands everywhere else.
   */
  async runAvdDisplayCommand(args: string[]) {
    checkAvdDisplayCommand(args);
    await verifyTaAvd(this);
    this.guard?.assertValid();
    this.signal?.throwIfAborted();
    return run(adb, ['-s', this.serial, ...args], {timeout: 15000, signal: this.signal});
  }
  async removeForward(hostPort: number) {
    await this.adb(['forward', '--remove', 'tcp:' + hostPort]);
  }
  /** Launch the app's launcher activity, resolved from the device instead of hardcoding it. */
  async launch(opts: {clearTask?: boolean} = {}) {
    if (!this.pkg) throw Error('No package bound to this broker');
    const resolved = await this.adb(['shell', 'cmd', 'package', 'resolve-activity', '--brief', '-c', 'android.intent.category.LAUNCHER', this.pkg]);
    const component = resolved.stdout.trim().split('\n').map(s => s.trim()).find(s => s.startsWith(this.pkg + '/'));
    if (!component) throw Error('Launcher activity not found for ' + this.pkg);
    const startArgs = opts.clearTask ? ['shell', 'am', 'start', '--activity-clear-task', '-n', component] : ['shell', 'am', 'start', '-n', component];
    const started = await this.adb(startArgs);
    if (started.code !== 0) throw Error('Could not launch ' + this.pkg);
    return component;
  }
}

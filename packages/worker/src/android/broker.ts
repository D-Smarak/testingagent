import {adb, run} from '../runtime.ts';
import {ADB_TEXT, ANDROID_RUNTIME_PERMISSIONS, assertAllowlistedPackage} from '../../../contracts/src/index.ts';
import type {LeaseGuard} from '../lease.ts';

/**
 * Every adb side effect goes through this allowlist, scoped to one device and one package.
 * Global device changes (settings, wm, svc, reboot, logcat clearing, other packages) are refused.
 */
const LOGCAT_FORBIDDEN = /^(-c|--clear|-G|--buffer-size|-P|--prune|-L)/;
const TCP = /^tcp:\d{2,5}$/;
const point = (v: string) => /^\d{1,5}$/.test(v);
/** `input text` argument as the device shell receives it: shell-inert ASCII, spaces encoded as `%s`. */
const ENCODED_TEXT = /^(?:[A-Za-z0-9@._+,:=\/-]|%s){1,512}$/;
const hierarchyDump = (args: string[]) => args.length === 5 &&
  args[0] === 'shell' && args[1] === '-tt' && args[2] === 'uiautomator' && args[3] === 'dump' && args[4] === '/dev/tty';

export function checkAdbCommand(args: string[], pkg: string | null): void {
  const deny = (why: string) => {
    throw Object.assign(Error(`Device command refused (${why}): ${args.slice(0, 6).join(' ')}`), {deviceCommandRefused: true});
  };
  const [a0, a1, a2, a3] = args;
  const own = (value: string | undefined) => !!pkg && value === pkg;
  if (args.length === 1 && a0 === 'get-state') return;
  if (args.length === 3 && a0 === 'emu' && a1 === 'avd' && a2 === 'name') return;
  if (a0 === 'exec-out' && a1 === 'screencap' && a2 === '-p' && args.length === 3) return;
  if (a0 === 'logcat') {
    if (args.slice(1).some(x => LOGCAT_FORBIDDEN.test(x))) deny('log buffer changes are global');
    if (!args.includes('-d')) deny('logcat must be a bounded dump');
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
    if (a1 === 'dumpsys' && a2 === 'window' && args.length <= 4) return;
    if (a1 === 'dumpsys' && a2 === 'gfxinfo' && own(a3) && (args.length === 4 || (args.length === 5 && ['reset', 'framestats'].includes(args[4])))) return;
    if (a1 === 'dumpsys' && a2 === 'meminfo' && own(a3) && args.length === 4) return;
    if (a1 === 'pidof' && own(a2) && args.length === 3) return;
    if (a1 === 'date' && (args.length === 2 || (args.length === 3 && a2 === '+%s'))) return;
    if (a1 === 'am' && a2 === 'start' && a3 === '-n' && args.length === 5 && pkg && args[4].startsWith(pkg + '/')) return;
    if (a1 === 'am' && a2 === 'start' && a3 === '-a' && args.length === 9 &&
        args[4] === 'android.intent.action.VIEW' && args[5] === '-d' && /^[a-z0-9:/._-]+$/i.test(args[6]) &&
        args[7] === '-p' && own(args[8])) return;
    if (a1 === 'am' && a2 === 'force-stop' && own(a3) && args.length === 4) return;
    if (a1 === 'pm' && a2 === 'clear' && own(a3) && args.length === 4) return;
    // Runtime permission state of the granted package only, from an exact list (never development/signature permissions).
    if (a1 === 'pm' && (a2 === 'grant' || a2 === 'revoke') && own(a3) && args.length === 5 && ANDROID_RUNTIME_PERMISSIONS.includes(args[4])) return;
    if (a1 === 'cmd' && a2 === 'package' && a3 === 'resolve-activity' && args.length === 8 && args[4] === '--brief' && args[5] === '-c' && args[6] === 'android.intent.category.LAUNCHER' && own(args[7])) return;
    if (pkg && hierarchyDump(args)) return;
    if (pkg && a1 === 'input') {
      if (a2 === 'keyevent' && args.length === 4 && ['KEYCODE_BACK', 'KEYCODE_ENTER', 'KEYCODE_TAB'].includes(a3)) return;
      if (a2 === 'tap' && args.length === 5 && args.slice(3).every(point)) return;
      if (a2 === 'swipe' && args.length === 8 && args.slice(3, 7).every(point) && args[7] === '350') return;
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

export class DeviceBroker {
  readonly pkg: string | null;
  constructor(readonly serial: string, pkg: string | null, private readonly guard?: LeaseGuard, private readonly signal?: AbortSignal) {
    this.pkg = pkg === null ? null : assertAllowlistedPackage(pkg);
  }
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
      // Typed text goes to the focused window: it must be the granted app's, not a dialog, shade or another app.
      if (args[2] === 'text') await this.assertFocusedWindow();
      this.guard?.assertValid();
      this.signal?.throwIfAborted();
    }
    return run(adb, ['-s', this.serial, ...args], {timeout: opts.timeout ?? 15000, signal: this.signal});
  }
  /** Resolve the foreground app PID and sample only that process. No externally supplied PID or command. */
  async sampleCpu() {
    if (!this.pkg) throw Error('No package bound to this broker');
    await this.assertForeground();
    const found = await this.adb(['shell', 'pidof', this.pkg], {timeout: 5000});
    const pid = found.stdout.trim();
    if (found.code !== 0 || !/^\d{1,10}$/.test(pid)) return undefined;
    this.guard?.assertValid();
    this.signal?.throwIfAborted();
    const result = await run(adb, ['-s', this.serial, 'shell', 'top', '-b', '-n', '2', '-d', '1', '-p', pid],
      {timeout: 5000, signal: this.signal});
    const verified = await this.adb(['shell', 'pidof', this.pkg], {timeout: 5000});
    return result.code === 0 && verified.code === 0 && verified.stdout.trim() === pid ? {pid, output: result.stdout} : undefined;
  }
  async assertForeground() {
    const result = await this.adb(['shell', 'dumpsys', 'activity', 'activities'], {timeout: 5000});
    const packages = [...result.stdout.matchAll(/\b(?:topResumedActivity|mResumedActivity)\s*[:=]\s*ActivityRecord\{[^\r\n]*?\bu\d+\s+([\w.]+)\//g)].map(match => match[1]);
    if (!this.pkg || result.code !== 0 || packages.length === 0 || packages.some(pkg => pkg !== this.pkg)) {
      throw Object.assign(Error('The granted Android package is not the only resumed app'), {policyBlocked: true});
    }
  }
  async assertFocusedWindow() {
    // Android 15 reports focus under `displays`; older releases (common on team phones) under `windows`.
    let focused: (string | undefined)[] = [];
    for (const section of ['displays', 'windows']) {
      const result = await this.adb(['shell', 'dumpsys', 'window', section], {timeout: 5000});
      // Every focus line must name an activity window of the granted package; `null`, the shade or a system dialog fail closed.
      if (result.code === 0) focused = [...result.stdout.matchAll(/\bmCurrentFocus=([^\r\n]*)/g)].map(match => /^Window\{[^}]*?\bu\d+\s+([\w.]+)\/[^}]*\}/.exec(match[1])?.[1]);
      if (focused.length) break;
    }
    if (!this.pkg || focused.length === 0 || focused.some(pkg => pkg !== this.pkg)) {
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
  async removeForward(hostPort: number) {
    await this.adb(['forward', '--remove', 'tcp:' + hostPort]);
  }
  /** Launch the app's launcher activity, resolved from the device instead of hardcoding it. */
  async launch() {
    if (!this.pkg) throw Error('No package bound to this broker');
    const resolved = await this.adb(['shell', 'cmd', 'package', 'resolve-activity', '--brief', '-c', 'android.intent.category.LAUNCHER', this.pkg]);
    const component = resolved.stdout.trim().split('\n').map(s => s.trim()).find(s => s.startsWith(this.pkg + '/'));
    if (!component) throw Error('Launcher activity not found for ' + this.pkg);
    const started = await this.adb(['shell', 'am', 'start', '-n', component]);
    if (started.code !== 0) throw Error('Could not launch ' + this.pkg);
    return component;
  }
}

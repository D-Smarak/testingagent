import {adb, run} from '../runtime.ts';
import {assertAllowlistedPackage} from '../../../contracts/src/index.ts';
import type {LeaseGuard} from '../lease.ts';

/**
 * Every adb side effect goes through this allowlist, scoped to one device and one package.
 * Global device changes (settings, wm, svc, reboot, logcat clearing, other packages) are refused.
 */
const LOGCAT_FORBIDDEN = /^(-c|--clear|-G|--buffer-size|-P|--prune|-L)/;
const TCP = /^tcp:\d{2,5}$/;
const point = (v: string) => /^\d{1,5}$/.test(v);
const swipeDuration = (v: string) => /^\d{3,4}$/.test(v) && Number(v) >= 100 && Number(v) <= 1500;
/**
 * Safe character alphabet for `adb shell input text`: strictly shell-inert (no spaces, quotes, $, `, ;, |, &,
 * redirects, globs, parens, braces, backslashes, or control characters). Spaces are encoded as `%s` by encodeAdbText.
 */
const SAFE_ADB_TEXT = /^[A-Za-z0-9@._:+/%,-]{1,160}$/;
const ALLOWED_KEYEVENTS = new Set([
  'KEYCODE_BACK', 'KEYCODE_ENTER', 'KEYCODE_TAB', 'KEYCODE_DEL', 'KEYCODE_FORWARD_DEL',
  'KEYCODE_MOVE_END', 'KEYCODE_MOVE_HOME', 'KEYCODE_DPAD_UP', 'KEYCODE_DPAD_DOWN',
  'KEYCODE_DPAD_LEFT', 'KEYCODE_DPAD_RIGHT', 'KEYCODE_ESCAPE', 'KEYCODE_SPACE',
]);
/** Keys that may be repeated in one `input keyevent` call: caret moves and deletes, nothing that submits or navigates. */
const BATCH_KEYEVENTS = new Set(['KEYCODE_DEL', 'KEYCODE_FORWARD_DEL', 'KEYCODE_MOVE_END', 'KEYCODE_MOVE_HOME']);
export const MAX_KEY_BATCH = 64;
/** Standard app-scoped media/camera/notification/location runtime permissions safe to pre-grant on dev/stg builds. */
export const ALLOWED_RUNTIME_PERMISSIONS = [
  'android.permission.CAMERA',
  'android.permission.RECORD_AUDIO',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.READ_MEDIA_IMAGES',
  'android.permission.READ_MEDIA_VIDEO',
  'android.permission.READ_MEDIA_AUDIO',
  'android.permission.READ_MEDIA_VISUAL_USER_SELECTED',
  'android.permission.READ_EXTERNAL_STORAGE',
  'android.permission.WRITE_EXTERNAL_STORAGE',
  'android.permission.ACCESS_FINE_LOCATION',
  'android.permission.ACCESS_COARSE_LOCATION',
  'android.permission.BLUETOOTH_CONNECT',
] as const;
const ALLOWED_PERMISSION_SET = new Set<string>(ALLOWED_RUNTIME_PERMISSIONS);
const hierarchyDump = (args: string[]) => args.length === 5 &&
  args[0] === 'shell' && args[1] === '-tt' && args[2] === 'uiautomator' && args[3] === 'dump' && args[4] === '/dev/tty';

/** Encode printable text into bounded, shell-inert `adb shell input text` tokens (spaces become `%s`). */
export function encodeAdbText(raw: string): string[] {
  if (typeof raw !== 'string' || !raw.length || raw.length > 240 || /[\x00-\x1f\x7f]/.test(raw)) {
    throw Error('Android text input must be 1-240 printable characters without control characters');
  }
  const encoded = raw.replace(/ /g, '%s');
  if (!/^[A-Za-z0-9@._:+/%,-]+$/.test(encoded)) {
    throw Error('Android text input contains characters outside the safe ADB input alphabet');
  }
  const chunks: string[] = [];
  let i = 0;
  while (i < encoded.length) {
    let end = Math.min(i + 80, encoded.length);
    if (end < encoded.length && encoded[end - 1] === '%') end--;
    chunks.push(encoded.slice(i, end));
    i = end;
  }
  return chunks.filter(Boolean);
}

export function checkAdbCommand(args: string[], pkg: string | null): void {
  const deny = (why: string) => {
    throw Object.assign(Error(`Device command refused (${why}): ${args.slice(0, 6).join(' ')}`), {deviceCommandRefused: true});
  };
  const [a0, a1, a2, a3] = args;
  const own = (value: string | undefined) => !!pkg && value === pkg;
  if (args.length === 1 && a0 === 'get-state') return;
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
  if (a0 === 'install') {
    const flags = args.slice(1, -1);
    if (args.length >= 2 && flags.every(f => ['-r', '-t', '-g'].includes(f)) && args.at(-1)!.endsWith('.apk')) return;
    deny('install flags');
  }
  if (a0 === 'shell') {
    if (a1 === 'dumpsys' && ['battery', 'input_method'].includes(a2) && args.length === 3) return;
    if (a1 === 'dumpsys' && a2 === 'activity' && a3 === 'activities' && args.length === 4) return;
    if (a1 === 'dumpsys' && a2 === 'window' && args.length <= 4) return;
    if (a1 === 'dumpsys' && a2 === 'gfxinfo' && own(a3) && (args.length === 4 || (args.length === 5 && ['reset', 'framestats'].includes(args[4])))) return;
    if (a1 === 'pidof' && own(a2) && args.length === 3) return;
    if (a1 === 'date' && args.length <= 3) return;
    if (a1 === 'am' && a2 === 'start' && a3 === '-n' && args.length === 5 && pkg && args[4].startsWith(pkg + '/')) return;
    if (a1 === 'am' && a2 === 'start' && a3 === '-a' && args.length === 9 &&
        args[4] === 'android.intent.action.VIEW' && args[5] === '-d' && /^[a-z0-9:/._-]+$/i.test(args[6]) &&
        args[7] === '-p' && own(args[8])) return;
    if (a1 === 'am' && a2 === 'force-stop' && own(a3) && args.length === 4) return;
    if (a1 === 'pm' && a2 === 'clear' && own(a3) && args.length === 4) return;
    if (a1 === 'pm' && a2 === 'path' && own(a3) && args.length === 4) return;
    if (a1 === 'pm' && a2 === 'grant' && own(a3) && args.length === 5 && ALLOWED_PERMISSION_SET.has(args[4])) return;
    if (a1 === 'cmd' && a2 === 'package' && a3 === 'resolve-activity' && args.length === 8 && args[4] === '--brief' && args[5] === '-c' && args[6] === 'android.intent.category.LAUNCHER' && own(args[7])) return;
    if (pkg && hierarchyDump(args)) return;
    if (pkg && a1 === 'input') {
      if (a2 === 'keyevent' && args.length === 4 && ALLOWED_KEYEVENTS.has(a3)) return;
      // Bounded batch of editing keys only (used to clear a field in one round trip).
      if (a2 === 'keyevent' && args.length > 4 && args.length <= 3 + MAX_KEY_BATCH && args.slice(3).every(k => BATCH_KEYEVENTS.has(k))) return;
      if (a2 === 'tap' && args.length === 5 && args.slice(3).every(point)) return;
      if (a2 === 'swipe' && args.length === 8 && args.slice(3, 7).every(point) && swipeDuration(args[7])) return;
      if (a2 === 'text' && args.length === 4 && SAFE_ADB_TEXT.test(a3)) return;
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
      this.guard?.assertValid();
      this.signal?.throwIfAborted();
    }
    return run(adb, ['-s', this.serial, ...args], {timeout: opts.timeout ?? 15000, signal: this.signal});
  }
  async assertForeground() {
    const result = await this.adb(['shell', 'dumpsys', 'activity', 'activities'], {timeout: 5000});
    const packages = [...result.stdout.matchAll(/\b(?:topResumedActivity|mResumedActivity)\s*[:=]\s*ActivityRecord\{[^\r\n]*?\bu\d+\s+([\w.]+)\//g)].map(match => match[1]);
    if (!this.pkg || result.code !== 0 || packages.length === 0 || packages.some(pkg => pkg !== this.pkg)) {
      throw Object.assign(Error('The granted Android package is not the only resumed app'), {policyBlocked: true});
    }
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
  /** Type text into the focused input of the granted foreground app. Secret inputs redact any error details. */
  async typeText(raw: string, opts: {secret?: boolean} = {}) {
    let chunks: string[];
    try {
      chunks = encodeAdbText(raw);
    } catch (e) {
      throw opts.secret ? Error('Android secret input contains unsupported characters') : e;
    }
    for (const chunk of chunks) {
      const res = await this.adb(['shell', 'input', 'text', chunk], {timeout: 10000});
      if (res.code !== 0) throw Error(opts.secret ? 'Android secret text input failed' : 'Android text input failed');
    }
  }
  /** Erase up to `count` characters from the currently focused input field (bounded 1-120). */
  async eraseChars(count: number) {
    let remaining = Math.max(1, Math.min(120, Math.round(count)));
    await this.adb(['shell', 'input', 'keyevent', 'KEYCODE_MOVE_END']);
    while (remaining > 0) {
      const n = Math.min(MAX_KEY_BATCH, remaining);
      const res = await this.adb(['shell', 'input', 'keyevent', ...Array(n).fill('KEYCODE_DEL')]);
      if (res.code !== 0) throw Error('Android erase command failed');
      remaining -= n;
    }
  }
  /** Pre-grant standard runtime permissions scoped strictly to this granted package (pm clear revokes them). */
  async grantRuntimePermissions() {
    if (!this.pkg) throw Error('No package bound to this broker');
    for (const perm of ALLOWED_RUNTIME_PERMISSIONS) {
      await this.adb(['shell', 'pm', 'grant', this.pkg, perm], {timeout: 5000}).catch(() => {});
    }
  }
}

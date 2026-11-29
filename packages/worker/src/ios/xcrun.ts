import {execFileSync, spawn, type ChildProcess} from 'node:child_process';
import {env} from '../runtime.ts';

/**
 * The only iOS module that starts processes directly (like `android/avd.ts` for the emulator). Two cases the
 * supervised `run()` cannot serve: the long-lived app launch whose console streams while the app runs, and the
 * system plist decoder for usbmux replies (raw device data must not pass through `run()`'s secret redaction).
 * Executables are fixed absolute paths; arguments come only from typed callers in `packages/worker/src/ios/`.
 */
const XCRUN = '/usr/bin/xcrun';
const PLUTIL = '/usr/bin/plutil';

export type AppLaunch = {kind: 'simulator' | 'physical'; udid: string; bundleId: string};

/** Launch the app with its console attached; fixed flags, no caller-supplied app arguments. */
export function spawnAppWithConsole(launch: AppLaunch): ChildProcess {
  const args = launch.kind === 'simulator'
    ? ['simctl', 'launch', '--console-pty', '--terminate-running-process', launch.udid, launch.bundleId]
    : ['devicectl', 'device', 'process', 'launch', '--device', launch.udid, '--terminate-existing', '--console', launch.bundleId];
  return spawn(XCRUN, args, {stdio: ['ignore', 'pipe', 'pipe'], env: env()});
}

/** Decode an XML/binary plist to JSON with macOS's own parser. */
export function plistToJson(body: Buffer): any {
  return JSON.parse(execFileSync(PLUTIL, ['-convert', 'json', '-o', '-', '-'], {input: body, timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'], env: env()}).toString('utf8'));
}

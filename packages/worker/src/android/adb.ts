import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {adb, env, evidence, run} from '../runtime.ts';
import {parseAvdName} from './avd.ts';
import type {DeviceBroker} from './broker.ts';

/** Devices visible to the local ADB server. Emulators report kind 'emulator' (AVD names resolved in A3). */
export async function androidDevices() {
  const r = await run(adb, ['devices', '-l'], {timeout: 5000});
  const devices = r.stdout
    .split('\n')
    .slice(1)
    .filter(l => /\sdevice\s/.test(l))
    .map(l => {
      const id = l.split(/\s/)[0];
      return {id, platform: 'android', kind: id.startsWith('emulator-') ? 'emulator' : 'physical', avdName: undefined as string | undefined, info: {status: 'connected', description: l.split(/\s/).slice(2).join(' ')}};
    });
  // Emulators identify their AVD (read-only console query); grants on emulators only count for TestingAgent's ta-* AVDs.
  for (const d of devices.filter(d => d.kind === 'emulator')) {
    const response = await run(adb, ['-s', d.id, 'emu', 'avd', 'name'], {timeout: 5000});
    if (response.code === 0) d.avdName = parseAvdName(response.stdout);
  }
  return devices;
}

type TrackedDevice = Awaited<ReturnType<typeof androidDevices>>[number];

/**
 * M9: device discovery off the dispatch path. M8 ran `adb devices -l` (+ one `emu avd name` per emulator) inside every
 * lease poll; the tracker refreshes in the background every `refreshMs` (default 10 s) and immediately after `invalidate()`
 * (an ADB error, a job ending on a device). Readers get the last known list without waiting; the first read blocks once.
 */
export class DeviceTracker {
  private devices: TrackedDevice[] = [];
  private refreshedAt = 0;
  private inFlight?: Promise<TrackedDevice[]>;
  private timer?: NodeJS.Timeout;
  failures = 0;
  constructor(private readonly discover: () => Promise<TrackedDevice[]> = androidDevices, readonly refreshMs = 10_000) {}

  start() {
    if (this.timer) return this;
    this.timer = setInterval(() => void this.refresh().catch(() => undefined), this.refreshMs);
    this.timer.unref();
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  refresh(): Promise<TrackedDevice[]> {
    if (!this.inFlight) {
      this.inFlight = this.discover()
        .then(list => {
          this.devices = list;
          this.refreshedAt = Date.now();
          this.failures = 0;
          return list;
        })
        .catch(e => {
          this.failures++;
          throw e;
        })
        .finally(() => {
          this.inFlight = undefined;
        });
    }
    return this.inFlight;
  }

  /** Last known devices; blocks only when never refreshed or older than 3 refresh periods (tracker stalled). */
  async current(): Promise<TrackedDevice[]> {
    if (!this.refreshedAt || Date.now() - this.refreshedAt > this.refreshMs * 3) return this.refresh().catch(() => this.devices);
    return this.devices;
  }

  /** Force a background refresh soon (ADB error, device job finished, USB event). */
  invalidate() {
    void this.refresh().catch(() => undefined);
  }

  ageMs() {
    return this.refreshedAt ? Date.now() - this.refreshedAt : Infinity;
  }
}

export async function deviceReady(broker: DeviceBroker) {
  const r = await broker.adb(['get-state'], {timeout: 5000});
  if (r.stdout.trim() !== 'device') throw Object.assign(Error('Authorized Android device is disconnected'), {deviceUnavailable: true});
  const battery = await broker.adb(['shell', 'dumpsys', 'battery'], {timeout: 5000});
  const level = Number(battery.stdout.match(/level:\s*(\d+)/)?.[1] || 0);
  if (level < 5) throw Object.assign(Error('Android battery below 5%; device testing postponed'), {deviceUnavailable: true});
  return {level, charging: /powered: true/.test(battery.stdout)};
}

/** Screenshot via exec-out (binary-safe direct subprocess). The command is allowlisted by the broker first. */
export async function androidCapture(broker: DeviceBroker, dir: string, name = 'screen.png') {
  const {checkAdbCommand} = await import('./broker.ts');
  checkAdbCommand(['exec-out', 'screencap', '-p'], broker.pkg);
  const file = path.join(dir, name);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(adb, ['-s', broker.serial, 'exec-out', 'screencap', '-p'], {env: env()});
    const output = fs.createWriteStream(file);
    let error = '', exited = false, finished = false, done = false;
    const finish = (e?: Error) => {
      if (done) return;
      if (e || (exited && finished)) {
        done = true;
        clearTimeout(timer);
        e ? reject(e) : resolve();
      }
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(Error('Screenshot timed out'));
    }, 10000);
    child.stdout.pipe(output);
    child.stderr.on('data', b => (error += b.toString()));
    output.on('error', finish);
    output.on('finish', () => {
      finished = true;
      finish();
    });
    child.on('error', finish);
    child.on('close', code => {
      exited = true;
      finish(code !== 0 ? Error('Screenshot unavailable: ' + error) : undefined);
    });
  });
  return evidence(file, 'image/png');
}

/** True when the device serial is no longer attached and authorized (USB drop, revoked authorization, adb restart). */
export async function deviceSerialGone(serial: string): Promise<boolean> {
  try {
    const r = await run(adb, ['-s', serial, 'get-state'], {timeout: 5000});
    return r.code !== 0 || r.stdout.trim() !== 'device';
  } catch {
    return true;
  }
}

/** True when the device is no longer attached and authorized (USB drop, revoked authorization, adb restart). */
export async function deviceGone(broker: DeviceBroker) {
  return deviceSerialGone(broker.serial);
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {run} from '../runtime.ts';

type IOSDevice = {
  id: string;
  platform: 'ios';
  kind: 'simulator' | 'physical';
  info: {status: 'connected' | 'disconnected'; model?: string};
};
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9-]{8,80}$/.test(value);

export function simulatorDevices(report: any): IOSDevice[] {
  const devices: IOSDevice[] = [];
  for (const [runtime, entries] of Object.entries(report?.devices ?? {})) {
    if (!/^com\.apple\.CoreSimulator\.SimRuntime\.iOS-/.test(runtime) || !Array.isArray(entries)) continue;
    for (const item of entries) {
      if (!identifier(item?.udid) || item.isAvailable !== true) continue;
      devices.push({id: 'ios:simulator:' + item.udid, platform: 'ios', kind: 'simulator',
        info: {status: item.state === 'Booted' ? 'connected' : 'disconnected'}});
    }
  }
  return devices;
}

export function physicalIOSDevices(report: any): IOSDevice[] {
  if (!Array.isArray(report?.result?.devices)) return [];
  const devices: IOSDevice[] = [];
  for (const item of report.result.devices) {
    const hardware = item?.hardwareProperties;
    const connection = item?.connectionProperties;
    const udid = hardware?.udid ?? item?.identifier;
    if (hardware?.platform !== 'iOS' || !identifier(udid) || connection?.pairingState !== 'paired') continue;
    devices.push({id: 'ios:physical:' + udid, platform: 'ios', kind: 'physical',
      info: {status: connection.tunnelState === 'connected' ? 'connected' : 'disconnected',
        ...(typeof hardware.marketingName === 'string' ? {model: hardware.marketingName.slice(0, 80)} : {})}});
  }
  return devices;
}

let lastScan = -Infinity;
let cached: Promise<IOSDevice[]> | undefined;

/** Discovery only. Share one bounded Xcode inventory across worker heartbeats. */
export async function iosDevices(): Promise<IOSDevice[]> {
  if (process.platform !== 'darwin') return [];
  if (!cached || performance.now() - lastScan >= 15_000) {
    lastScan = performance.now();
    cached = scan();
  }
  return cached;
}

async function scan(): Promise<IOSDevice[]> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-ios-inventory-'));
  try {
    const report = path.join(scratch, 'devices.json');
    const [simulators, physical] = await Promise.all([
      run('/usr/bin/xcrun', ['simctl', 'list', 'devices', '--json'], {timeout: 4500})
        .then(result => result.code === 0 ? simulatorDevices(JSON.parse(result.stdout)) : []).catch(() => []),
      run('/usr/bin/xcrun', ['devicectl', 'list', 'devices', '--json-output', report], {timeout: 4500})
        .then(result => result.code === 0 ? physicalIOSDevices(JSON.parse(fs.readFileSync(report, 'utf8'))) : []).catch(() => []),
    ]);
    return [...simulators, ...physical];
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

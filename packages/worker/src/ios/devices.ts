import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {run} from '../runtime.ts';
import {keepIOSSimulator} from './keep.ts';

type IOSDevice = {
  id: string;
  platform: 'ios';
  kind: 'simulator' | 'physical';
  info: {status: 'connected' | 'disconnected'; model?: string; name?: string};
};
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9-]{8,80}$/.test(value);

export async function readSimulatorReport(runCommand = run) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-simctl-'));
  try {
    const report = path.join(scratch, 'devices.json');
    // Read the inventory before log redaction can turn numeric fields into invalid JSON.
    const result = await runCommand('/bin/sh', ['-c', '/usr/bin/xcrun simctl list -j devices > "$1"', 'ta-simctl', report], {timeout: 4500});
    if (result.code !== 0) throw Error(`simctl list exited ${result.code}`);
    return JSON.parse(fs.readFileSync(report, 'utf8'));
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

export function simulatorDevices(report: any): IOSDevice[] {
  const devices: IOSDevice[] = [];
  for (const [runtime, entries] of Object.entries(report?.devices ?? {})) {
    if (!/^com\.apple\.CoreSimulator\.SimRuntime\.iOS-/.test(runtime) || !Array.isArray(entries)) continue;
    for (const item of entries) {
      if (!identifier(item?.udid) || item.isAvailable !== true) continue;
      // D-42: the simulator's name goes to the coordinator only when it is a TestingAgent-owned `ta-*` simulator (the
      // D-28 grant scope); other simulator names (which may carry a person's name) are not reported.
      const name = typeof item.name === 'string' && /^ta-[a-z0-9-]{1,40}$/.test(item.name) ? item.name : undefined;
      devices.push({id: 'ios:simulator:' + item.udid, platform: 'ios', kind: 'simulator',
        info: {status: item.state === 'Booted' ? 'connected' : 'disconnected', ...(name ? {name} : {})}});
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
    // Newer Xcode also lists simulators in devicectl; they are reported once, by simctl, as `simulator`.
    if (hardware?.reality === 'virtual' || /simulator/i.test(String(hardware?.deviceType ?? ''))) continue;
    devices.push({id: 'ios:physical:' + udid, platform: 'ios', kind: 'physical',
      info: {status: connection.tunnelState === 'connected' ? 'connected' : 'disconnected',
        ...(typeof hardware.marketingName === 'string' ? {model: hardware.marketingName.slice(0, 80)} : {})}});
  }
  return devices;
}

let lastScan = -Infinity;
let cached: Promise<IOSDevice[]> | undefined;

/** Share one bounded Xcode inventory across worker heartbeats. */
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
      readSimulatorReport()
        .then(inventory => {
          keepIOSSimulator(inventory);
          return simulatorDevices(inventory);
        }).catch(() => []),
      run('/usr/bin/xcrun', ['devicectl', 'list', 'devices', '--json-output', report], {timeout: 4500})
        .then(result => result.code === 0 ? physicalIOSDevices(JSON.parse(fs.readFileSync(report, 'utf8'))) : []).catch(() => []),
    ]);
    // A device both tools list is a simulator (simctl knows only simulators): never report it as physical.
    const simulatorIds = new Set(simulators.map(device => device.id.slice('ios:simulator:'.length)));
    return [...simulators, ...physical.filter(device => !simulatorIds.has(device.id.slice('ios:physical:'.length)))];
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

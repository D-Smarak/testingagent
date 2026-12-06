import {avdMemoryGate} from '../android/avd.ts';
import {workerConfig} from '../config.ts';
import {assertHostDiskFloor} from '../platform/disk.ts';
import {availableMemoryBytes} from '../platform/memory.ts';
import {run, state} from '../runtime.ts';

type SimctlDevice = {name: string; udid: string; state: string; isAvailable: boolean};
type SimulatorReport = {devices?: Record<string, SimctlDevice[]>};

export function simulatorToBoot(report: SimulatorReport, name: string, site: string | undefined) {
  if (site !== 'mac-lab' || !/^ta-[a-z0-9-]{1,40}$/.test(name)) return;
  const devices = Object.entries(report.devices ?? {})
    .filter(([runtime]) => runtime.startsWith('com.apple.CoreSimulator.SimRuntime.iOS-'))
    .flatMap(([, entries]) => entries);
  if (devices.some(device => ['Booted', 'Booting', 'Shutting Down'].includes(device.state))) return;
  const matches = devices.filter(device => device.isAvailable && device.name === name);
  if (matches.length === 1 && matches[0].state === 'Shutdown' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(matches[0].udid)) {
    return matches[0].udid;
  }
}

let retryAfter = 0;
let bootInProgress = false;

/** Restore the configured, existing simulator without delaying the worker heartbeat. */
export function keepIOSSimulator(report: SimulatorReport) {
  const name = process.env.TESTINGAGENT_IOS_KEEP;
  const site = process.env.TESTINGAGENT_SITE || workerConfig.site;
  if (!name || bootInProgress || Date.now() < retryAfter) return;
  const udid = simulatorToBoot(report, name, site);
  if (!udid) return;
  bootInProgress = true;
  void bootSimulator(name, udid, site).finally(() => {
    bootInProgress = false;
    retryAfter = Date.now() + 120_000;
  });
}

async function bootSimulator(name: string, udid: string, site: string | undefined) {
  try {
    assertHostDiskFloor(state, site, process.env.TESTINGAGENT_MIN_FREE_DISK_GIB);
    const memory = avdMemoryGate(availableMemoryBytes(), process.env.TESTINGAGENT_AVD_MIN_FREE_MIB);
    if (!memory.allowed) throw Error(`${memory.freeMiB} MiB available, ${memory.needMiB} MiB required`);
    console.log(`ios-keep ${name}: booting`);
    const result = await run('/usr/bin/xcrun', ['simctl', 'bootstatus', udid, '-b'], {timeout: 300_000});
    if (result.code !== 0) throw Error(`simctl bootstatus exited ${result.code}`);
    console.log(`ios-keep ${name}: boot complete`);
  } catch (error) {
    console.error(`ios-keep ${name}: ${(error as Error).message}`);
  }
}

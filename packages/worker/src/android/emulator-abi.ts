import type {DeviceBroker} from './broker.ts';

/** Only an x86_64 emulator needs the ARM translation override. */
export async function emulatorNeedsArmTranslation(broker: Pick<DeviceBroker, 'serial' | 'adb'>, engineAbis: string[]) {
  if (!/^emulator-\d+$/.test(broker.serial) || !engineAbis.includes('arm64-v8a') || engineAbis.includes('x86_64')) return false;
  const abi = await broker.adb(['shell', 'getprop', 'ro.product.cpu.abi'], {timeout: 5000});
  return abi.code === 0 && abi.stdout.trim() === 'x86_64';
}

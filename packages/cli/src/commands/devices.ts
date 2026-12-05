import type {Command} from 'commander';
import {privateJson} from '../paths.ts';
import {ANDROID_PACKAGE_ALLOWLIST, COORDINATOR_IOS_BUNDLE_IDS, deviceGrantRequest} from '../../../contracts/src/index.ts';
import {run, adb} from '../../../worker/src/runtime.ts';
import {adminApi, show} from '../api.ts';

export function register(program: Command) {
  const device = program.command('device');
  device.command('attach').option('--android <serial>', 'Device serial, or auto', 'auto').action(async opts => {
    const r = await run(adb, ['devices', '-l']);
    const devices = r.stdout.split('\n').slice(1).filter(l => /\sdevice\s/.test(l));
    if (!devices.length) throw Error('No authorized Android device');
    const serial = opts.android === 'auto' ? devices[0].split(/\s/)[0] : opts.android;
    if (!devices.some(l => l.startsWith(serial + ' ') || l.startsWith(serial + '\t'))) throw Error('Device is not authorized');
    // The attached device is recorded without a package: packages are granted per device on the coordinator.
    privateJson('device.json', {serial});
    show({device: serial, status: 'attached', grants: 'use: testingagent device grant ' + serial + ' --package <allowlisted package>'});
  });
  device.command('list').option('--json').action(async () => show(await adminApi('/devices')));
  device
    .command('grant')
    .argument('<deviceId>')
    .option('--package <name>', `Android device: one of ${ANDROID_PACKAGE_ALLOWLIST.join(', ')}`)
    .option('--bundle-id <id>', `ios:* device: one of ${COORDINATOR_IOS_BUNDLE_IDS.join(', ')}`)
    .action(async (deviceId, opts) => show(await adminApi(`/devices/${encodeURIComponent(deviceId)}/grants`, deviceGrantRequest(deviceId, opts))));
  const avd = device.command('avd').description('TestingAgent-owned emulators (ta-* AVDs; one runs at a time unless mac-lab sets TESTINGAGENT_AVD_MAX_RUNNING)');
  avd.command('list').action(async () => {
    const {avdList, AVD_PROFILES} = await import('../../../worker/src/android/avd.ts');
    show({profiles: AVD_PROFILES, avds: await avdList()});
  });
  avd.command('create').argument('<profile>', 'ta-small-phone | ta-large-phone | ta-foldable | ta-tablet').option('--name <name>', 'AVD name ta-<suffix> (two AVDs of one profile)')
    .action(async (profile, o) => show(await (await import('../../../worker/src/android/avd.ts')).avdCreate(profile, o.name)));
  avd.command('start').argument('<name>').option('--port <port>', 'even console port 5554-5584 (default: first free)')
    .action(async (name, o) => show(await (await import('../../../worker/src/android/avd.ts')).avdStart(name, undefined, o.port === undefined ? undefined : Number(o.port))));
  avd.command('stop').argument('<name>').action(async name => show(await (await import('../../../worker/src/android/avd.ts')).avdStop(name)));
  device
    .command('revoke-grant')
    .argument('<deviceId>')
    .requiredOption('--package <name>')
    .action(async (deviceId, opts) => show(await adminApi(`/devices/${encodeURIComponent(deviceId)}/grants/${encodeURIComponent(opts.package)}`, undefined, 'DELETE')));
}

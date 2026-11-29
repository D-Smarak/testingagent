import fs from 'node:fs';
import path from 'node:path';
import type {Command} from 'commander';
import {secretDir, state} from '../paths.ts';
import {loadWorkerConfig, workerConfigFile} from '../../../worker/src/config.ts';
import {parseLightJobs} from '../../../contracts/src/index.ts';
import {IOS_BUNDLE_ID} from '../../../worker/src/ios/policy.ts';
import {workerCapabilities, workerName} from '../../../worker/src/capabilities.ts';
import {adminApi, show} from '../api.ts';
import {alive, start, stop} from '../processes.ts';
import {join} from './lifecycle.ts';

export function register(program: Command) {
  const worker = program.command('worker');
  worker.command('join').option('--server <url>').option('--pair <code>').option('--name <name>', 'Worker name', workerName()).action(async opts => {
    if (Boolean(opts.server) !== Boolean(opts.pair)) throw Error('Supply --server and --pair together');
    await join(opts.name, opts.server, opts.pair);
  });
  worker.command('status').option('--fleet', 'List workers registered with the coordinator').action(async opts => {
    if (opts.fleet) show((await adminApi('/overview')).workers);
    else show({paired: fs.existsSync(path.join(secretDir, 'worker.json')), running: alive('worker.pid'), capabilities: workerCapabilities()});
  });
  worker.command('start').action(() => start('worker', 'packages/worker/src/index.ts'));
  worker.command('stop').action(async () => stop('worker'));
  worker.command('restart').action(async () => {
    await stop('worker');
    start('worker', 'packages/worker/src/index.ts');
  });
  worker.command('pair-code').action(async () => show(await adminApi('/pairing', {})));
  worker
    .command('configure')
    .description('Write non-secret worker paths (.state/worker-config.json)')
    .option('--workspace <name=dir...>', 'Named workspace root(s) for registered repositories')
    .option('--android-sdk <dir>')
    .option('--adb <path>')
    .option('--flutter-sdk <version=dir...>', 'Flutter SDK path(s) keyed by exact version')
    .option('--container-engine <podman|docker>')
    .option('--java-home <dir>')
    .option('--site <name>')
    .option('--ios-bundle-id <ids...>', 'Exact owner-approved iOS dev/stg bundle IDs')
    .option('--clear-ios-bundle-ids', 'Disable local iOS builds')
    .option('--tool-dir <dirs...>', 'Tool search directories')
    .option('--light-jobs <n>', 'Concurrent light-lane jobs on this worker (1-6, default 1; the heavy lane always runs one)')
    .option('--show', 'Print the resolved configuration')
    .action(opts => {
      const saved = fs.existsSync(workerConfigFile) ? JSON.parse(fs.readFileSync(workerConfigFile, 'utf8')) : {};
      const pairs = (list: string[] | undefined) => Object.fromEntries((list ?? []).map(entry => {
        const [k, v] = entry.split('=');
        if (!k || !v || !path.isAbsolute(v) || !fs.existsSync(v)) throw Error('Expected name=/existing/absolute/path: ' + entry);
        return [k, v];
      }));
      if (opts.containerEngine && !['podman', 'docker'].includes(opts.containerEngine)) throw Error('Container engine must be podman or docker');
      if (opts.site && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(opts.site)) throw Error('Invalid site name');
      if (opts.javaHome && (!path.isAbsolute(opts.javaHome) || !fs.existsSync(path.join(opts.javaHome, 'bin/java')))) throw Error('Java home must contain bin/java');
      if (opts.toolDir?.some((dir: string) => !path.isAbsolute(dir) || !fs.statSync(dir).isDirectory())) throw Error('Tool directories must be existing absolute paths');
      if (opts.iosBundleId && opts.clearIosBundleIds) throw Error('Choose either setting or clearing the iOS bundle IDs');
      if (opts.iosBundleId?.some((id: string) => !IOS_BUNDLE_ID.test(id))) throw Error('Invalid iOS bundle ID');
      const lightJobs = opts.lightJobs !== undefined ? parseLightJobs(opts.lightJobs) : undefined;
      const next = {
        ...saved,
        workspaceRoots: {...(saved.workspaceRoots ?? {}), ...pairs(opts.workspace)},
        flutterSdks: {...(saved.flutterSdks ?? {}), ...pairs(opts.flutterSdk)},
        ...(opts.androidSdk ? {androidSdk: opts.androidSdk} : {}),
        ...(opts.adb ? {adb: opts.adb} : {}),
        ...(opts.containerEngine ? {containerEngine: opts.containerEngine} : {}),
        ...(opts.javaHome ? {javaHome: opts.javaHome} : {}),
        ...(opts.site ? {site: opts.site} : {}),
        ...(opts.iosBundleId || opts.clearIosBundleIds ? {iosAllowedBundleIds: [...new Set<string>(opts.iosBundleId ?? [])]} : {}),
        ...(opts.toolDir ? {toolDirs: opts.toolDir} : {}),
        ...(lightJobs !== undefined ? {lightJobs} : {}),
      };
      if (!opts.show) {
        fs.mkdirSync(state, {recursive: true, mode: 0o700});
        const staged = workerConfigFile + '.' + process.pid + '.tmp';
        try {
          fs.writeFileSync(staged, JSON.stringify(next, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
          fs.renameSync(staged, workerConfigFile);
        } finally {
          fs.rmSync(staged, {force: true});
        }
      }
      show(loadWorkerConfig());
    });
}

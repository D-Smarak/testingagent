import fs from 'node:fs';
import path from 'node:path';
import type {Command} from 'commander';
import {privateJson} from '../../../../apps/coordinator/src/config.ts';
import {loadWorkerConfig, workerConfigFile} from '../../../worker/src/config.ts';
import {ENGINE_REGISTRY} from '../../../worker/src/engines/index.ts';
import {adminApi, show} from '../api.ts';
import {start, stop} from '../processes.ts';
import {join} from './lifecycle.ts';

export function register(program: Command) {
  const worker = program.command('worker');
  worker.command('join').option('--server <url>').option('--pair <code>').option('--name <name>', 'Worker name', 'fedora-local').action(async opts => {
    if (opts.server && opts.pair) {
      const r = await fetch(opts.server + '/api/v1/worker/join', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({code: opts.pair, name: opts.name, capabilities: {engines: Object.keys(ENGINE_REGISTRY)}})});
      const result: any = await r.json();
      if (!r.ok) throw Error(result.error);
      privateJson('worker.json', {...result, server: opts.server});
    } else await join(opts.name);
  });
  worker.command('start').action(() => start('worker', 'packages/worker/src/index.ts'));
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
    .option('--show', 'Print the resolved configuration')
    .action(opts => {
      const saved = fs.existsSync(workerConfigFile) ? JSON.parse(fs.readFileSync(workerConfigFile, 'utf8')) : {};
      const pairs = (list: string[] | undefined) => Object.fromEntries((list ?? []).map(entry => {
        const [k, v] = entry.split('=');
        if (!k || !v || !path.isAbsolute(v) || !fs.existsSync(v)) throw Error('Expected name=/existing/absolute/path: ' + entry);
        return [k, v];
      }));
      const next = {
        ...saved,
        workspaceRoots: {...(saved.workspaceRoots ?? {}), ...pairs(opts.workspace)},
        flutterSdks: {...(saved.flutterSdks ?? {}), ...pairs(opts.flutterSdk)},
        ...(opts.androidSdk ? {androidSdk: opts.androidSdk} : {}),
        ...(opts.adb ? {adb: opts.adb} : {}),
        ...(opts.containerEngine ? {containerEngine: opts.containerEngine === 'docker' ? 'docker' : 'podman'} : {}),
      };
      if (!opts.show) fs.writeFileSync(workerConfigFile, JSON.stringify(next, null, 2) + '\n', {mode: 0o600});
      show(loadWorkerConfig());
    });
}

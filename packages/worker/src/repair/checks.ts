import fs from 'node:fs';
import path from 'node:path';
import {root} from '../config.ts';
import {pinnedImage, runInContainer} from '../runners/container-runner.ts';

const jobImage = () => {
  const image = pinnedImage('job') || pinnedImage('node');
  if (!image) throw Error('Pinned node job image missing');
  return image;
};

/** Independent checks run in a networkless, read-only container with source mounted read-only and no host credentials. */
export async function independentChecks(project: any, tree: string, signal?: AbortSignal) {
  const cmd: string[] = project.testCommand;
  if (!cmd?.length) throw Error('Independent test command required');
  const fixtures = path.join(root, 'fixtures');
  if (cmd[0] === 'node' && String(cmd[1]).startsWith(fixtures))
    return runInContainer({image: jobImage(), memory: '256m', tmpfsSize: '32m', workdir: '/workspace', signal, timeoutMs: 120000, mounts: [{host: tree, target: '/workspace', mode: 'ro'}, {host: fixtures, target: '/acceptance', mode: 'ro'}], command: ['node', String(cmd[1]).replace(fixtures, '/acceptance'), ...cmd.slice(2)]});
  if (cmd[0] === 'python3' && String(cmd[1]) === path.join(fixtures, 'android/unit-check.py')) {
    const py = fs.readdirSync(path.join(root, '.tools/python'), {withFileTypes: true}).find(n => n.isDirectory() && n.name.startsWith('cpython-3.12.'))?.name;
    if (!py) throw Error('Managed Python 3.12 missing');
    return runInContainer({
      image: jobImage(), memory: '384m', tmpfsSize: '64m', workdir: '/workspace', signal, timeoutMs: 120000,
      mounts: [{host: tree, target: '/workspace', mode: 'ro'}, {host: fixtures, target: '/app/fixtures', mode: 'ro'}, {host: path.join(root, '.tools/jdk17'), target: '/app/.tools/jdk17', mode: 'ro'}, {host: path.join(root, '.tools/python', py), target: '/tools/python', mode: 'ro'}],
      command: ['/tools/python/bin/python3', '/app/fixtures/android/unit-check.py'],
    });
  }
  const mounts = [{host: tree, target: '/workspace', mode: 'ro' as const}];
  const mapped = cmd.map((arg, index) => {
    if (!path.isAbsolute(arg)) return arg;
    if (arg === tree || arg.startsWith(tree + '/')) return '/workspace' + arg.slice(tree.length);
    if (fs.existsSync(arg) && fs.statSync(arg).isFile()) {
      const target = '/acceptance/' + index + '-' + path.basename(arg);
      mounts.push({host: arg, target, mode: 'ro'});
      return target;
    }
    return arg;
  });
  return runInContainer({image: jobImage(), workdir: '/workspace', signal, timeoutMs: 180000, mounts, command: mapped});
}

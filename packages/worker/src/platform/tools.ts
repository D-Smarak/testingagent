import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {root, workerConfig} from '../config.ts';

function executable(file: string) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile() ? fs.realpathSync(file) : undefined;
  } catch {
    return undefined;
  }
}

export function toolDirectories() {
  return [
    ...workerConfig.toolDirs.map(dir => path.resolve(root, dir)),
    path.join(root, '.tools/static-venv/bin'),
    path.join(root, '.tools/bin'),
    ...(process.env.PATH ?? '').split(path.delimiter),
    ...(process.platform === 'darwin' ? [
      ...(process.env.HOMEBREW_PREFIX ? [path.join(process.env.HOMEBREW_PREFIX, 'bin')] : []),
      '/opt/homebrew/bin', '/usr/local/bin',
    ] : []),
  ].filter(dir => path.isAbsolute(dir));
}

export function findTool(name: string) {
  for (const dir of toolDirectories()) {
    const tool = executable(path.join(dir, name));
    if (tool) return tool;
  }
  return undefined;
}

export function resolveJavaHome() {
  const bundled = path.join(root, '.tools/jdk17');
  for (const candidate of [workerConfig.javaHome, process.env.JAVA_HOME, bundled, path.join(bundled, 'Contents/Home')]) {
    if (candidate && executable(path.join(path.resolve(root, candidate), 'bin/java'))) return path.resolve(root, candidate);
  }
  if (process.platform === 'darwin') {
    const macHome = spawnSync('/usr/libexec/java_home', ['-F', '-v', '17'], {encoding: 'utf8', timeout: 3000}).stdout?.trim();
    if (macHome && executable(path.join(macHome, 'bin/java'))) return macHome;
  }
  const java = findTool('java');
  return java && !(process.platform === 'darwin' && java === '/usr/bin/java') ? path.dirname(path.dirname(java)) : undefined;
}

export function hasIOSRuntimeTools() {
  return process.platform === 'darwin' &&
    spawnSync('/usr/bin/xcrun', ['--find', 'simctl'], {stdio: 'ignore', timeout: 3000}).status === 0;
}

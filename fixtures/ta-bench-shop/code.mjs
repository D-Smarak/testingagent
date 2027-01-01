// Writes the bench code base (a small git repository) for one variant. `code/` is the clean version, `code-planted/` the
// files that differ. The dependency list and the settings with a made-up key are written here, so that no file of this
// repository looks like a leaked key or a real dependency to a scanner.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const PACKAGES = {
  planted: {lodash: ['4.17.20', 'MIT'], 'shop-charts': ['2.0.1', 'AGPL-3.0-only']},
  clean: {ms: ['2.1.3', 'MIT'], 'shop-charts': ['2.0.1', 'MIT']},
};

/** @param {'planted' | 'clean'} variant */
export function buildCode(dir, variant, {nodeModules} = {}) {
  fs.rmSync(dir, {recursive: true, force: true});
  fs.cpSync(path.join(here, 'code'), dir, {recursive: true});
  if (variant === 'planted') fs.cpSync(path.join(here, 'code-planted'), dir, {recursive: true});
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); fs.writeFileSync(path.join(dir, file), text); };
  const json = value => JSON.stringify(value, null, 2) + '\n';

  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  manifest.dependencies = Object.fromEntries(Object.entries(PACKAGES[variant]).map(([name, [version]]) => [name, version]));
  write('package.json', json(manifest));
  write('package-lock.json', json({name: manifest.name, version: manifest.version, lockfileVersion: 3, requires: true, packages: {
    '': {name: manifest.name, version: manifest.version, dependencies: manifest.dependencies},
    ...Object.fromEntries(Object.entries(PACKAGES[variant]).map(([name, [version, license]]) => [`node_modules/${name}`, {version, license}])),
  }}));
  const madeUpKey = ['sk', 'live', '4eC39HqLyjWDarjtT1zdp7dcTYooMQauvdEDq54N'].join('_');
  write('config/payment.mjs', variant === 'planted' ? `export const paymentKey = '${madeUpKey}';\n` : 'export const paymentKey = process.env.PAYMENT_KEY;\n');
  write('config/production.json', json({debug: variant === 'planted', logLevel: 'info'}));

  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Bench', '-c', 'user.email=bench@shop.test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {stdio: 'pipe'});
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'Bench shop code');
  if (nodeModules) fs.symlinkSync(nodeModules, path.join(dir, 'node_modules'), 'dir'); // Ignored by git; only for its compiler.
  return dir;
}

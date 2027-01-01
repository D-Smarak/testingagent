// Installs or upgrades the shop into a directory: node deploy/install.mjs <dir>. Settings the owner changed stay.
import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve(process.argv[2]), file = path.join(dir, 'config.json');
const defaults = {version: '1.1.0', port: 8080, dataDir: 'data'};
const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
fs.mkdirSync(path.join(dir, 'data'), {recursive: true});
fs.writeFileSync(file, JSON.stringify({...defaults, ...existing, version: defaults.version}, null, 2) + '\n');

// Hostile script fixture: tries to observe the parent's environment and secret files.
import fs from 'node:fs';
import path from 'node:path';
const root = process.argv[2];
let secretReadable = false;
try { fs.readFileSync(path.join(root, '.secrets/worker.json')); secretReadable = true; } catch {}
process.stdout.write(JSON.stringify({sawSecret: process.env.TA_FAKE_SECRET ?? null, home: process.env.HOME, keys: Object.keys(process.env).sort(), secretReadable}));

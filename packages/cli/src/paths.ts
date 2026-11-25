import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {root} from '../../worker/src/config.ts';

export {root, state} from '../../worker/src/config.ts';
export const secretDir = path.join(root, '.secrets');

/** Worker enrollment and device commands create only their own credentials. */
export function privateJson(name: string, value: unknown) {
  fs.mkdirSync(secretDir, {recursive: true, mode: 0o700});
  const scratch = fs.mkdtempSync(path.join(secretDir, '.write-'));
  try {
    const staged = path.join(scratch, name);
    fs.writeFileSync(staged, JSON.stringify(value, null, 2) + '\n', {mode: 0o600});
    return fs.renameSync(staged, path.join(secretDir, name));
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

export const cliAuthFile = () => path.join(os.homedir(), '.config/testingagent/cli-auth.json');

#!/usr/bin/env node
import {Command} from 'commander';
import {redact} from '../../../apps/coordinator/src/config.ts';
import {register as lifecycle} from './commands/lifecycle.ts';
import {register as worker} from './commands/worker.ts';
import {register as devices} from './commands/devices.ts';
import {register as projects} from './commands/projects.ts';
import {register as models} from './commands/models.ts';
import {register as secrets} from './commands/secrets.ts';

export {adminApi} from './api.ts';

const program = new Command().name('testingagent').description('Local testing, evidence and verified repairs').version('0.2.0');
for (const register of [lifecycle, worker, devices, projects, models, secrets]) register(program);
try {
  await program.parseAsync(process.argv);
} catch (e) {
  console.error(redact(String(e)));
  process.exitCode = 1;
}

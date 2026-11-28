#!/usr/bin/env node
import {Command} from 'commander';
import {redactText} from '../../worker/src/shared/redact.ts';
import {register as lifecycle} from './commands/lifecycle.ts';
import {register as worker} from './commands/worker.ts';
import {register as devices} from './commands/devices.ts';
import {register as projects} from './commands/projects.ts';
import {register as models} from './commands/models.ts';
import {register as secrets} from './commands/secrets.ts';
import {register as report} from './commands/report.ts';
import {register as init} from './commands/init.ts';
import {register as operations} from './commands/operations.ts';
import {register as mcp} from './commands/mcp.ts';
import {register as buildCommands} from './commands/build.ts';

export {adminApi} from './api.ts';

const program = new Command().name('testingagent').description('Local testing, evidence and verified repairs').version('0.2.0');
for (const register of [lifecycle, worker, devices, projects, models, secrets, report, init, operations, mcp, buildCommands]) register(program);
try {
  await program.parseAsync(process.argv);
} catch (e) {
  console.error(redactText(String(e)));
  process.exitCode = 1;
}

import fs from 'node:fs';
import path from 'node:path';
import type {Command} from 'commander';
import {state} from '../../../../apps/coordinator/src/config.ts';
import {adminApi, show} from '../api.ts';

export function register(program: Command) {
  program.command('budget').option('--limit <usd>').option('--parallel <count>').action(async opts => {
    let value = await adminApi('/settings/budget');
    if (opts.limit || opts.parallel)
      value = await adminApi('/settings/budget', {...value, limitUsd: opts.limit ? Number(opts.limit) : value.limitUsd, maxParallel: opts.parallel ? Number(opts.parallel) : value.maxParallel}, 'PUT');
    show(value);
  });
  const models = program.command('models');
  models.command('refresh').action(async () => {
    show(await adminApi('/models/refresh', {}));
    fs.writeFileSync(path.join(state, 'model-roles.json'), JSON.stringify(await adminApi('/settings/models'), null, 2));
  });
  models.command('set').argument('<role>').argument('<model>').action(async (role, model) => {
    const roles = await adminApi('/settings/models');
    roles[role] = model;
    show(await adminApi('/settings/models', roles, 'PUT'));
  });
}

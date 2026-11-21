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
  models
    .command('probe')
    .description('Live admission probe: $0 catalog price, tools, forced tool choice, structured verdict (and an image verdict for vision)')
    .option('--tier <tier>', 'Probe one tier pool (light, standard, deep, vision)')
    .option('--model <id...>', 'Probe specific candidate model ids')
    .option('--image', 'Also require an image verdict')
    .option('--out <file>', 'Write the results as JSON')
    .action(async opts => {
      const results = await adminApi('/models/probe', {tier: opts.tier, models: opts.model, image: opts.image === true}, 'POST', 30 * 60_000);
      if (opts.out) fs.writeFileSync(path.resolve(opts.out), JSON.stringify({time: new Date().toISOString(), results}, null, 2) + '\n');
      show(results);
      if (results.some((r: any) => !r.pass)) process.exitCode = 1;
    });
  models
    .command('benchmark')
    .description('Score up to 3 free candidates on the frozen golden suite (tests/golden) before tier promotion')
    .argument('<models...>')
    .option('--out <file>', 'Write the results as JSON')
    .action(async (list: string[], opts) => {
      const results = await adminApi('/models/benchmark', {models: list}, 'POST', 30 * 60_000);
      if (opts.out) fs.writeFileSync(path.resolve(opts.out), JSON.stringify({time: new Date().toISOString(), results}, null, 2) + '\n');
      show(results.map((r: any) => ({model: r.model, score: r.score, complete: r.complete, passed: r.passed, ran: r.ran, cases: r.cases, error: r.error,
        failed: r.results?.filter((x: any) => !x.pass && !x.inconclusive).map((x: any) => x.id + (x.error ? ' (' + x.error.slice(0, 60) + ')' : '')),
        inconclusive: r.results?.filter((x: any) => x.inconclusive).map((x: any) => x.id + ' (' + (x.error ?? '').slice(0, 60) + ')')})));
    });
  models
    .command('provider')
    .description('Declare the Google AI Studio free-tier provider (aistudio/<model>). Under free-only it also needs a fresh attestation')
    .argument('<name>', 'aistudio')
    .option('--enable')
    .option('--disable')
    .option('--billing <kind>', 'free-tier (owner declaration that the key has no billing) or unknown')
    .option('--attestation-model <id>', 'A paid-only model id that must be refused with a free-tier 429 (e.g. gemini-3.1-pro-preview)')
    .action(async (name, opts) => {
      if (name !== 'aistudio') throw Error('Only the aistudio provider is configurable');
      const aistudio: Record<string, unknown> = {};
      if (opts.enable) aistudio.enabled = true;
      if (opts.disable) aistudio.enabled = false;
      if (opts.billing) aistudio.billing = opts.billing;
      if (opts.attestationModel) aistudio.attestationModel = opts.attestationModel;
      show(await adminApi('/settings/model-providers', {aistudio}, 'PUT'));
    });
  models
    .command('attest')
    .description('Live free-tier attestation for AI Studio: a paid-only model must be refused with a free-tier 429')
    .argument('<name>', 'aistudio')
    .action(async name => {
      if (name !== 'aistudio') throw Error('Only the aistudio provider needs attestation');
      const result = await adminApi('/models/providers/aistudio/attest', {});
      show(result);
      if (!result.freeTier) process.exitCode = 1;
    });
  models.command('tiers').description('Show tier pools, probe records and active cooldowns').action(async () => show(await adminApi('/models/tiers')));
  for (const [name, add] of [['promote', true], ['demote', false]] as const)
    models
      .command(name)
      .argument('<tier>')
      .argument('<model>')
      .option('--first', 'Insert at the front of the pool')
      .action(async (tier, model, opts) => {
        const current = await adminApi('/models/tiers');
        const pool: string[] = (current.tiers[tier] ?? []).filter((m: string) => m !== model);
        if (add) opts.first ? pool.unshift(model) : pool.push(model);
        const {tiers, cooldownSeconds, probeMaxAgeDays, minBenchmarkScore} = current;
        show(await adminApi('/settings/model-tiers', {tiers: {...tiers, [tier]: pool}, cooldownSeconds, probeMaxAgeDays, minBenchmarkScore}, 'PUT'));
      });
  models.command('set').argument('<role>').argument('<model>').action(async (role, model) => {
    const roles = await adminApi('/settings/models');
    roles[role] = model;
    show(await adminApi('/settings/models', roles, 'PUT'));
  });
}

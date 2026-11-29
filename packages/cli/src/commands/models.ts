import fs from 'node:fs';
import path from 'node:path';
import type {Command} from 'commander';
import {state} from '../paths.ts';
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
    .command('probe-decision')
    .description('Live System One decision probe (noul/choice/score, 0 output tokens) for explabs/clef')
    .option('--model <id>', 'Approved explabs decision model id', 'explabs/clef')
    .option('--out <file>', 'Write the probe result as JSON')
    .action(async opts => {
      const result = await adminApi('/models/decision-probe', {model: opts.model}, 'POST', 60_000);
      if (opts.out) fs.writeFileSync(path.resolve(opts.out), JSON.stringify(result, null, 2) + '\n');
      show(result);
      if (!result.pass) process.exitCode = 1;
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
    .command('benchmark-decision')
    .description('M7: grade a System One decision model (default explabs/clef) on the frozen golden suite via /v1/systemone')
    .argument('[model]', 'decision model', 'explabs/clef')
    .option('--out <file>', 'Write the result as JSON')
    .action(async (model: string, opts) => {
      const r = await adminApi('/models/decision-benchmark', {model}, 'POST', 15 * 60_000);
      if (opts.out) fs.writeFileSync(path.resolve(opts.out), JSON.stringify({time: new Date().toISOString(), result: r}, null, 2) + '\n');
      show({model: r.model, score: r.score, complete: r.complete, passed: r.passed, ran: r.ran, cases: r.cases, outputTokens: r.outputTokens, inputTokens: r.inputTokens,
        failed: r.results?.filter((x: any) => !x.pass && !x.inconclusive).map((x: any) => x.id),
        inconclusive: r.results?.filter((x: any) => x.inconclusive).map((x: any) => x.id + ' (' + (x.error ?? '').slice(0, 60) + ')')});
      if (!r.complete) process.exitCode = 2;
    });
  models
    .command('provider')
    .description('Declare a free-tier model provider (aistudio or explabs)')
    .argument('<name>', 'aistudio or explabs')
    .option('--enable')
    .option('--disable')
    .option('--billing <kind>', 'free-tier (owner declaration that the key has no billing) or unknown')
    .option('--base-url <url>', 'Override provider OpenAI-compatible base URL')
    .option('--attestation-model <id>', 'AI Studio: paid-only model id that must answer 429 on free tier')
    .option('--allow-models <csv>', 'Experiential Labs: comma-separated list of owner-approved free model ids')
    .action(async (name, opts) => {
      if (name !== 'aistudio' && name !== 'explabs') throw Error('Only aistudio and explabs providers are configurable');
      const patch: Record<string, unknown> = {};
      if (opts.enable) patch.enabled = true;
      if (opts.disable) patch.enabled = false;
      if (opts.billing) patch.billing = opts.billing;
      if (opts.baseUrl) patch.baseUrl = opts.baseUrl;
      if (name === 'aistudio' && opts.attestationModel) patch.attestationModel = opts.attestationModel;
      if (name === 'explabs' && opts.allowModels !== undefined) {
        patch.allowedFreeModels = String(opts.allowModels).split(',').map(s => s.trim()).filter(Boolean);
      }
      show(await adminApi('/settings/model-providers', {[name]: patch}, 'PUT'));
    });
  models
    .command('catalog')
    .description('List live model IDs available from a configured provider')
    .argument('<name>', 'explabs')
    .option('--refresh', 'Bypass the 1-hour cache')
    .action(async (name, opts) => {
      if (name !== 'explabs') throw Error('Catalog listing supports explabs');
      show(await adminApi('/models/providers/explabs/catalog' + (opts.refresh ? '?refresh=true' : '')));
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
  models
    .command('class1')
    .description('Show or replace the subscription CLI models the owner approved for Class 1 (live data) jobs (D-30)')
    .argument('[ids...]', 'Exact <cli>:<model> ids; omit to show the current list')
    .option('--clear', 'Approve none (the default: Class 1 refuses every subscription CLI)')
    .action(async (ids: string[], opts) => {
      const roles = await adminApi('/settings/models');
      if (!opts.clear && !ids.length) return show(roles.class1Subscription ?? []);
      show((await adminApi('/settings/models', {...roles, class1Subscription: opts.clear ? [] : ids}, 'PUT')).class1Subscription);
    });
  models.command('set').argument('<role>').argument('<model>').action(async (role, model) => {
    const roles = await adminApi('/settings/models');
    roles[role] = model;
    show(await adminApi('/settings/models', roles, 'PUT'));
  });
}

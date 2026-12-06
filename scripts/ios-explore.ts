#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Command, Option} from 'commander';

/**
 * Run an explorer on a granted iPhone (USB tunnel) or TestingAgent simulator.
 *
 * Default (no `--profile`): the C6 companion explorer (`packages/worker/src/ios/explore-ios.ts`), unchanged.
 * `--profile m9-baseline|w10` (W10 X3.4): the explore core loop (`explore-core.ts`) over the companion driver
 * (`explore-driver-companion.ts`), with the `w10` plug-ins (reward ledger v2, world graph, ranking levels, human model,
 * X4 checks) for the `companion` driver kind. Synthetic lanes only (D-31: exploration and learning never run on
 * `staging-live`).
 * `--auth fixture` (with `--profile`): sign in to the TestingAgent fixture app first, with the same steps
 * (`FIXTURE_AUTH_STEPS`), auth route prefixes, synthetic account (`FIXTURE_ACCOUNTS.userA`) and deny list as the
 * Android packet harness, so iOS runs explore past /sign-in exactly as P2 does on Android.
 */
const RANK_LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4'] as const;

export type IosExploreArgs = {
  mode: 'c6' | 'core';
  udid: string; bundleId: string; kind: 'simulator' | 'physical'; lane: 'staging-live' | 'qa-clone' | 'local';
  steps: number; minutes: number; seed?: number; out?: string;
  profile?: 'm9-baseline' | 'w10';
  rankLevels?: (typeof RANK_LEVELS)[number][];
  humanMode?: 'fast' | 'human';
  persona?: string;
  /** `fixture`: run the fixture sign-in bootstrap before exploring (core mode only). */
  auth?: 'fixture';
};

/**
 * The deny pattern of the C6 explorer for a lane: the mobile (Flutter) target's pattern, and on `staging-live` also the
 * staging target's own pattern, which carries the W11 rules (rows of people, counted lists, number-only controls,
 * "message", bookmark, ...). The explorer adds `STAGING_EXTRA_DENY` itself.
 */
export function iosDenyPattern(project: any, lane: IosExploreArgs['lane']): string {
  const flutter = (project?.targets ?? []).filter((t: any) => t.kind === 'flutter' && t.explorer?.denyActionPattern);
  const base: string | undefined = flutter[0]?.explorer.denyActionPattern;
  if (!base) throw Error('No Flutter explorer config with a denyActionPattern in targets/nepolive/project.json');
  const stg: string | undefined = lane === 'staging-live' ? flutter.find((t: any) => t.environment === 'staging-live')?.explorer.denyActionPattern : undefined;
  return stg && stg !== base ? `${base}|${stg}` : base;
}

export function parseIosExploreArgs(argv: string[]): IosExploreArgs {
  const program = new Command()
    .exitOverride()
    .requiredOption('--udid <udid>')
    .requiredOption('--bundle-id <id>')
    .addOption(new Option('--kind <kind>').choices(['simulator', 'physical']).makeOptionMandatory())
    .addOption(new Option('--lane <lane>').choices(['staging-live', 'qa-clone', 'local']).makeOptionMandatory())
    .option('--steps <n>', 'Maximum steps', '40')
    .option('--minutes <n>', 'Maximum minutes', '6')
    .option('--seed <n>', 'Jitter PRNG seed (recorded for replay)')
    .option('--out <dir>', 'Evidence directory (default .state/reports/fleet/W4/C6/explore-<time>, or W10/X3.4 with --profile)')
    .addOption(new Option('--profile <profile>', 'run the explore core loop with this explorer profile (default: the C6 explorer)').choices(['m9-baseline', 'w10']))
    .option('--rank-levels <list>', 'w10: ranking levels to switch on, e.g. L2,L3 (default: the profile default)')
    .addOption(new Option('--human <mode>', 'w10: human input model mode').choices(['fast', 'human']))
    .option('--persona <name>', 'w10: human persona (default careful)')
    .addOption(new Option('--auth <recipe>', 'sign in before exploring: fixture = the TestingAgent fixture app with its synthetic account (as the Android P2 harness)').choices(['fixture']));
  program.parse(argv, {from: 'user'});
  const o = program.opts();
  const rankLevels = o.rankLevels ? String(o.rankLevels).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  for (const l of rankLevels ?? []) if (!(RANK_LEVELS as readonly string[]).includes(l)) throw Error(`unknown rank level ${l} (${RANK_LEVELS.join(', ')})`);
  const args: IosExploreArgs = {
    mode: o.profile ? 'core' : 'c6',
    udid: o.udid, bundleId: o.bundleId, kind: o.kind, lane: o.lane, steps: Number(o.steps), minutes: Number(o.minutes),
    ...(o.seed ? {seed: Number(o.seed)} : {}), ...(o.out ? {out: o.out} : {}),
    ...(o.profile ? {profile: o.profile} : {}), ...(rankLevels ? {rankLevels: rankLevels as IosExploreArgs['rankLevels']} : {}),
    ...(o.human ? {humanMode: o.human} : {}), ...(o.persona ? {persona: o.persona} : {}), ...(o.auth ? {auth: o.auth} : {}),
  };
  if (args.mode === 'core' && args.lane === 'staging-live') throw Error('--profile runs exploration: synthetic lanes only (local or qa-clone; D-31, CONTRACTS §4)');
  if (args.mode === 'c6' && (rankLevels || o.human || o.persona)) throw Error('--rank-levels, --human and --persona need --profile w10');
  if (args.mode === 'c6' && args.auth) throw Error('--auth needs --profile (the core loop runs the sign-in bootstrap)');
  return args;
}

/** The sign-in recipe, deny list and inputs a core-mode run uses: the fixture's with `--auth fixture`, else the project's. */
export async function iosCoreRunInputs(a: Pick<IosExploreArgs, 'auth'>, projectDeny: string) {
  if (a.auth !== 'fixture') return {denyActionPattern: projectDeny, sampleInputs: ['nepal', 'test', '123'], authenticate: false as const};
  const {FIXTURE_AUTH_PREFIXES, FIXTURE_AUTH_STEPS, FIXTURE_DENY} = await import('./x10/harness.ts');
  const {FIXTURE_ACCOUNTS} = await import('./x10/policy.ts');
  return {
    denyActionPattern: FIXTURE_DENY, sampleInputs: ['TA bench', '42'], authenticate: true as const,
    authSteps: FIXTURE_AUTH_STEPS as any[], authRoutePrefixes: [...FIXTURE_AUTH_PREFIXES], creds: {...FIXTURE_ACCOUNTS.userA},
  };
}

async function main() {
  const a = parseIosExploreArgs(process.argv.slice(2));
  const {root, state} = await import('../packages/worker/src/runtime.ts');
  const {assertGranted, IosAppSession} = await import('../packages/worker/src/ios/session.ts');
  assertGranted(a.udid, a.bundleId);
  const project = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
  // The mobile (Flutter) target's explorer config: never the web target's, whose deny list is for a different UI.
  const explorer = project.targets.find((t: any) => t.kind === 'flutter' && t.explorer?.denyActionPattern)?.explorer;
  if (!explorer) throw Error('No Flutter explorer config with a denyActionPattern in targets/nepolive/project.json');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');

  if (a.mode === 'c6') {
    const {exploreIos} = await import('../packages/worker/src/ios/explore-ios.ts');
    const outDir = a.out ?? path.join(state, 'reports/fleet/W4/C6', 'explore-' + stamp);
    const summary = await exploreIos({
      udid: a.udid, bundleId: a.bundleId, kind: a.kind, lane: a.lane,
      maxSteps: a.steps, maxMinutes: a.minutes, seed: a.seed,
      denyActionPattern: iosDenyPattern(project, a.lane), outDir,
      learnFile: path.join(state, 'learn', `nepolive-ios-${a.lane}.json`),
      sampleInputs: ['nepal', 'test', '123'],
    });
    console.log(JSON.stringify({outDir, steps: summary.steps, states: summary.graph.uniqueStates, routes: summary.graph.uniqueRoutes, findings: summary.findings.length, apiOps: summary.apiOps.length, learning: summary.learning}, null, 2));
    return;
  }

  const {CompanionExploreDriver, iosSessionTransport} = await import('../packages/worker/src/engines/flutter/explore-driver-companion.ts');
  const {exploreDirect} = await import('../packages/worker/src/engines/flutter/explore-direct.ts');
  const {humanInputFor} = await import('../packages/worker/src/engines/flutter/explore-human.ts');
  const outDir = a.out ?? path.join(state, 'reports/fleet/W10/X3.4', `ios-${a.profile}-` + stamp);
  const seed = a.seed ?? (Date.now() & 0x7fffffff);
  const human = humanInputFor('companion', a.profile === 'w10' ? a.humanMode ?? 'fast' : 'fast', a.persona ?? 'careful', seed);
  const session = new IosAppSession(a.udid, a.bundleId, a.kind);
  const run = await iosCoreRunInputs(a, explorer.denyActionPattern);
  const driver = new CompanionExploreDriver(iosSessionTransport(session), {denyRegex: new RegExp(run.denyActionPattern, 'i'), human});
  try {
    await driver.start();
    const r = await exploreDirect({
      driver, profile: a.profile!, seed, maxSteps: a.steps, maxMinutes: a.minutes, outDir, ...run, deviceProfile: `ios-${a.kind}`,
      w10: {...(a.rankLevels ? {levels: a.rankLevels} : {}), human: {mode: a.humanMode ?? 'fast', persona: a.persona ?? 'careful'}},
    });
    const summary = {
      schemaVersion: 1, platform: 'ios', kind: a.kind, device: '…' + a.udid.replace(/-/g, '').slice(-4), bundleId: a.bundleId, lane: a.lane,
      profile: a.profile, driver: 'companion', auth: a.auth ?? null, bootstrapSucceeded: r.bootstrapSucceeded, seed, steps: r.steps, states: r.states, tapRoutes: r.tapRoutes, graphRoutes: r.graphRoutes, ms: r.ms,
      findings: r.findings, reward: r.reward ? {total: r.reward.total, byKind: r.reward.byKind} : null, w10: r.w10 ? {...r.w10, summary: undefined} : null,
      driverStats: driver.stats, trace: r.trace,
    };
    fs.mkdirSync(outDir, {recursive: true});
    fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    console.log(JSON.stringify({outDir, profile: a.profile, auth: a.auth ?? null, bootstrapSucceeded: r.bootstrapSucceeded, steps: r.steps, states: r.states, routes: r.tapRoutes.length, findings: r.findings.length, reward: r.reward?.total ?? null}, null, 2));
  } finally {
    await driver.close().catch(() => undefined);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(String(e?.stack ?? e)); process.exitCode = 1; });
}

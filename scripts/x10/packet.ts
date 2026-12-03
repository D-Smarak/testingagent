#!/usr/bin/env node
// W10 X8.1 — proof packets for the device site (mac-lab). Runbook: scripts/x10/README.md.
//
//   node_modules/.bin/tsx scripts/x10/packet.ts preflight --expect-sha <sha>
//   node_modules/.bin/tsx scripts/x10/packet.ts P0 --expect-sha <sha> [--devices 1a2b,3c4d] [--grants-file grants.json]
//   node_modules/.bin/tsx scripts/x10/packet.ts P2 --expect-sha <sha> --ios-udid <simulator udid>   # also iOS rows
//   node_modules/.bin/tsx scripts/x10/packet.ts P9 --expect-sha <sha>   # fixture-tier tuning cycles (I5/H4)
//   node_modules/.bin/tsx scripts/x10/packet.ts all --expect-sha <sha>
//   node_modules/.bin/tsx scripts/x10/packet.ts bundle            # tar every run, print the sha256 to send back
//   ... --dry-run                                                   # plan + static checks only (no device, no SDK)
//
// Evidence: .state/reports/fleet/W10/packets/<packet>/<run-id>/{manifest.json,summary.md,checks.json,...}
import fs from 'node:fs';
import path from 'node:path';
import {Command} from 'commander';
import {PacketRun, VERDICT_EXIT, listFiles, sha256File, type PacketVerdict} from './evidence.ts';
import {repoRoot} from './host.ts';
import {DEFAULT_OPTIONS, PACKETS, PACKET_DURATION, PACKET_TITLES, runPacket, type PacketName, type PacketOptions} from './packets.ts';

export const DEFAULT_OUT = path.join(repoRoot, '.state/reports/fleet/W10/packets');

export type PacketResult = {packet: PacketName; runId: string; dir: string; verdict: PacketVerdict; manifest: string; summary: string};

/** Run one packet end to end (never throws for a check failure: the verdict carries it). */
export async function runOne(packet: PacketName, o: Partial<PacketOptions> & {outRoot?: string; quiet?: boolean; argv?: string[]} = {}): Promise<PacketResult> {
  const opts: PacketOptions = {...DEFAULT_OPTIONS, ...o};
  const run = new PacketRun({packet, outRoot: o.outRoot ?? DEFAULT_OUT, repoRoot, dryRun: opts.dryRun, argv: o.argv ?? [], quiet: o.quiet});
  if (!o.quiet) console.log(`== ${packet}: ${PACKET_TITLES[packet]}${opts.dryRun ? ' (dry run)' : ''} — run ${run.id}`);
  try {
    await runPacket(run, packet, opts);
  } catch (e: any) {
    run.add({id: 'packet.crash', title: 'packet ran to the end', status: 'FAIL', reason: 'exception', detail: String(e?.stack ?? e).slice(0, 1200)});
  }
  const fin = run.finish();
  if (!o.quiet) console.log(`== ${packet}: ${fin.verdict} — ${path.relative(repoRoot, run.dir)}\n`);
  return {packet, runId: run.id, dir: run.dir, ...fin};
}

/** `all`: preflight, then P0…P9 in numeric order. Stops after a refusal; continues past BLOCKED (blocked is not stopped). */
export async function runAll(o: Partial<PacketOptions> & {outRoot?: string; quiet?: boolean; argv?: string[]} = {}): Promise<PacketResult[]> {
  const out: PacketResult[] = [];
  for (const p of PACKETS) {
    const r = await runOne(p, o);
    out.push(r);
    if (r.verdict === 'REFUSED') break;
  }
  return out;
}

/** Tar every packet run under `outRoot` (or the named run dirs) and return the tarball and its sha256. */
export async function bundle(outRoot = DEFAULT_OUT, opts: {quiet?: boolean; withImages?: boolean} = {}): Promise<{tarball: string; sha256: string; runs: number}> {
  const {spawnSync} = await import('node:child_process');
  const runs = fs.existsSync(outRoot) ? listFiles(outRoot).filter(f => f.endsWith('/manifest.json')).map(f => path.dirname(f)) : [];
  if (!runs.length) throw Error(`no packet runs under ${outRoot}`);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const tarball = path.join(path.dirname(outRoot), `packets-bundle-${stamp}.tar.gz`);
  // Screenshots stay on the Mac unless asked for (slow, shared WAN); manifest.json still carries their sha256.
  const exclude = opts.withImages ? [] : ['--exclude=*.png', '--exclude=*.jpg', '--exclude=*.mp4'];
  const r = spawnSync('tar', ['-czf', tarball, ...exclude, '-C', outRoot, ...runs], {encoding: 'utf8'});
  if (r.status !== 0) throw Error('tar failed: ' + r.stderr);
  const sha256 = sha256File(tarball);
  fs.writeFileSync(tarball + '.sha256', `${sha256}  ${path.basename(tarball)}\n`);
  const index = runs.map(rel => {
    const m = JSON.parse(fs.readFileSync(path.join(outRoot, rel, 'manifest.json'), 'utf8'));
    return `${m.packet}\t${m.runId}\t${m.verdict}\t${m.dryRun ? 'dry-run' : 'live'}\t${m.gitSha?.slice(0, 12) ?? ''}`;
  });
  if (!opts.quiet) console.log(['packet\trun\tverdict\tmode\tcommit', ...index].join('\n') + `\n\nbundle ${tarball}\nsha256 ${sha256}`);
  return {tarball, sha256, runs: runs.length};
}

function parseArgs(argv: string[]) {
  const program = new Command()
    .name('packet.ts')
    .argument('<packet>', `${PACKETS.join(' | ')} | all | bundle`)
    .option('--dry-run', 'print the plan and run only the static checks (no device, coordinator or Flutter SDK)')
    .option('--expect-sha <sha>', 'the W10 commit the handoff names (full or ≥ 7 characters)')
    .option('--lane <lane>', 'synthetic lane: local (fixture on loopback via adb reverse) or qa-clone', 'local')
    .option('--devices <list>', 'comma list of device serials or their last 4 characters (default: every authorized device)', '')
    .option('--grants-file <file>', 'output of `bin/testingagent device list --json` from the coordinator (default: query it live)')
    .option('--seeds <n>', 'seeds per arm', '5')
    .option('--seed-start <n>', 'first seed', '1')
    .option('--slot-minutes <n>', 'minutes per exploration slot', '10')
    .option('--steps <n>', 'maximum steps per slot', '300')
    .option('--soak-minutes <n>', 'P6 duration', '120')
    .option('--strategy <s>', 'rule | fast-check', 'rule')
    .option('--nepolive-package <pkg>', 'com.nepolive.nepo_live.dev or .stg, for the NepoLive halves')
    .option('--ios', 'also build the iOS simulator app (P4 cross-worker preparation)')
    .option('--ios-udid <udid>', 'P2/P6: also run the arms on this TestingAgent iOS simulator (companion driver, lane local, rows with platform ios)')
    .option('--tuning-gate-seeds <n>', 'P9: paired gate seeds per proposed change', '3')
    .option('--tuning-eval-seeds <n>', 'P9: index seeds per cycle (disjoint from the gate seeds)', '3')
    .option('--rebuild', 'rebuild the fixture even if this commit was built before')
    .option('--force', 'run the w10 arms even when the w10 plug-ins are not wired')
    .option('--model <cli:model>', 'P7 / I4: the plain agent\'s model, an admitted subscription model (D-29)', DEFAULT_OPTIONS.model)
    .option('--baseline-trace <file>', 'P0: trace.json from a pre-split commit to compare against')
    .option('--with-images', 'bundle: include screenshots (default: manifests, summaries, JSON and logs only)')
    .option('--out <dir>', 'evidence root', DEFAULT_OUT)
    .addHelpText('after', '\n' + PACKETS.map(p => `  ${p.padEnd(9)} ${PACKET_TITLES[p]}  (${PACKET_DURATION[p]})`).join('\n'));
  program.parse(argv, {from: 'user'});
  const a = program.opts();
  const packet = program.args[0];
  const opts: Partial<PacketOptions> & {outRoot: string; argv: string[]} = {
    dryRun: !!a.dryRun, expectSha: a.expectSha, lane: a.lane, devices: String(a.devices).split(',').map((s: string) => s.trim()).filter(Boolean), grantsFile: a.grantsFile,
    seeds: Number(a.seeds), seedStart: Number(a.seedStart), slotMinutes: Number(a.slotMinutes), steps: Number(a.steps), soakMinutes: Number(a.soakMinutes),
    strategy: a.strategy === 'fast-check' ? 'fast-check' : 'rule', nepolivePackage: a.nepolivePackage, ios: !!a.ios, rebuild: !!a.rebuild, force: !!a.force,
    baselineTrace: a.baselineTrace, model: String(a.model), outRoot: path.resolve(a.out), argv,
    ...(a.iosUdid ? {iosUdid: String(a.iosUdid)} : {}), tuningGateSeeds: Number(a.tuningGateSeeds), tuningEvalSeeds: Number(a.tuningEvalSeeds),
  };
  return {packet, opts, withImages: !!a.withImages};
}

async function main() {
  const argv = process.argv.slice(2);
  const {packet, opts, withImages} = parseArgs(argv);
  if (packet === 'bundle') { await bundle(opts.outRoot, {withImages}); return; }
  if (packet === 'all') {
    const rs = await runAll(opts);
    console.log(rs.map(r => `${r.packet.padEnd(9)} ${r.verdict}`).join('\n'));
    process.exitCode = Math.max(...rs.map(r => VERDICT_EXIT[r.verdict]));
    return;
  }
  if (!(PACKETS as readonly string[]).includes(packet)) throw Error(`unknown packet ${packet}: ${PACKETS.join(', ')}, all, bundle`);
  const r = await runOne(packet as PacketName, opts);
  process.exitCode = VERDICT_EXIT[r.verdict];
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('scripts/x10/packet.ts')) {
  main().catch(e => { console.error(String(e?.stack ?? e)); process.exitCode = 1; });
}

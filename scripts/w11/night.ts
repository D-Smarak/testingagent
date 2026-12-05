/**
 * W11 Y0.1 + Y1.1: overnight campaign of `mobile-explore` jobs on the real app's `.stg` build against staging-live,
 * with a staging health guard and resume. See scripts/w11/README.md.
 * Never reads account files or secrets: accounts are roles, the coordinator resolves credentials.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {runCampaign, type Timing} from './night-campaign.ts';
import {SimClient, deviceConnected, realClient} from './night-client.ts';
import {evaluate, measure, parseBaseline, type Baseline} from './night-guard.ts';
import {assignSlot, DEFAULT_ROLES, type Area} from './night-rotation.ts';
import {configMismatch, loadState, newState, saveState, type StateConfig} from './night-state.ts';

export const MAX_DEVICES = 5; // 600 requests/min fleet cap / 120 per device
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Feature areas are not target frontiers (the stg target declares none), so they come from the project featureMap; web-only/auth areas are left out.
const SKIP_AREAS = new Set(['admin-portal', 'auth-onboarding']);

export function areasFromManifest(manifest: any): Area[] {
  return (manifest.featureMap ?? []).filter((f: any) => !SKIP_AREAS.has(f.id))
    .map((f: any) => ({id: String(f.id), goal: `Explore the ${f.name}: ${f.summary}`.slice(0, 240)}));
}
export const areasFromList = (ids: string[]): Area[] => ids.map(id => ({id, goal: `Explore the ${id} area of the app`}));

export async function main(argv: string[]): Promise<number> {
  const {values: v} = parseArgs({args: argv, options: {
    hours: {type: 'string', default: '8'}, devices: {type: 'string'}, 'build-job': {type: 'string'}, 'build-sha256': {type: 'string'},
    roles: {type: 'string'}, areas: {type: 'string'}, state: {type: 'string'}, 'dry-run': {type: 'boolean', default: false},
    project: {type: 'string', default: 'nepolive'}, 'slot-minutes': {type: 'string', default: '30'}, 'gap-minutes': {type: 'string', default: '2'},
    hold: {type: 'string', default: '4'}, 'max-devices': {type: 'string', default: String(MAX_DEVICES)}, baseline: {type: 'string', default: 'infra/fleet/contabo/staging-baseline.json'},
    'guard-url-override': {type: 'string'}, package: {type: 'string', default: 'com.nepolive.nepo_live.stg'}, target: {type: 'string', default: 'nepolive-android-stg'}, 'clear-guard-stop': {type: 'boolean', default: false}, 'time-scale': {type: 'string'},
  }});
  const fail = (m: string) => { console.error('night: ' + m); return 2; };
  const devices = (v.devices ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const maxDevices = Math.min(MAX_DEVICES, Number(v['max-devices']));
  if (!devices.length || new Set(devices).size !== devices.length) return fail('--devices needs distinct serials, e.g. emulator-5556,emulator-5558');
  if (devices.length > maxDevices) return fail(`${devices.length} devices exceed --max-devices ${maxDevices} (ceiling ${MAX_DEVICES})`);
  if (!/^com\.nepolive\.nepo_live\.(?:stg|dev)$/.test(v.package!)) return fail('--package must be com.nepolive.nepo_live.stg or com.nepolive.nepo_live.dev');
  if (!/^[a-z][a-z0-9-]{1,60}$/.test(v.target!)) return fail('--target must be a target id');
  if (!v['build-job'] || !/^[a-f0-9-]{36}$/.test(v['build-job'])) return fail('--build-job must be a job uuid');
  if (!v['build-sha256'] || !/^[a-f0-9]{64}$/.test(v['build-sha256'])) return fail('--build-sha256 must be 64 hex chars');
  const roles = v.roles ? v.roles.split(',').map(s => s.trim()).filter(Boolean) : DEFAULT_ROLES;
  if (devices.length > roles.length) return fail('need at least as many roles as devices');
  const hours = Number(v.hours), slotMinutes = Number(v['slot-minutes']), gapMinutes = Number(v['gap-minutes']), hold = Number(v.hold);
  if (!(hours > 0) || !(slotMinutes >= 1 && slotMinutes <= 30) || !(gapMinutes >= 0) || !(Number.isInteger(hold) && hold >= 0)) return fail('invalid --hours/--slot-minutes (1-30)/--gap-minutes/--hold (0 = a device keeps its first account all night)');
  const dry = v['dry-run']!;
  const scale = Number(v['time-scale'] ?? (dry ? 600 : 1));

  const areas = v.areas ? areasFromList(v.areas.split(',').map(s => s.trim()).filter(Boolean))
    : areasFromManifest(JSON.parse(fs.readFileSync(path.join(repo, 'targets/nepolive/project.json'), 'utf8')));
  if (!areas.length) return fail('no feature areas (manifest has none; pass --areas a,b,c)');

  const date = new Date().toISOString().slice(0, 10);
  const stateFile = path.resolve(v.state ?? `.state/fleet/w11/night-${dry ? 'dry-' : ''}${date}.json`);
  const config: StateConfig = {hours, devices, roles, areas: areas.map(a => a.id), buildJobId: v['build-job'], buildSha256: v['build-sha256'], slotMinutes, gapMinutes, hold, project: v.project!};
  let state = loadState(stateFile);
  if (state) {
    const bad = configMismatch(state.config, config);
    if (bad.length) return fail(`state file ${stateFile} belongs to a different campaign (${bad.join(', ')} differ)`);
    console.log(`resuming ${stateFile}`);
  } else state = newState(config);

  const baseline: Baseline = parseBaseline(JSON.parse(fs.readFileSync(path.resolve(repo, v.baseline!), 'utf8')));
  const override = v['guard-url-override'];
  const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>(res => {
    if (signal?.aborted) return res();
    const t = setTimeout(res, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); res(); }, {once: true});
  });
  const timing: Timing = {slotMs: slotMinutes * 60000 / scale, gapMs: gapMinutes * 60000 / scale, pollMs: Math.max(50, 15000 / scale),
    guardIntervalMs: 15 * 60000 / scale, guardRetryMs: 60000 / scale, lostMs: (slotMinutes + 10) * 60000 / scale,
    retryMinMs: 12 * 60000 / scale, offlineWaitMs: 5 * 60000 / scale, loadWaitMs: 10 * 60000 / scale, stepMs: Math.max(50, 30000 / scale)};
  const log = (l: string) => console.log(`${new Date().toISOString()} ${l}`);

  if (dry) {
    console.log('DRY RUN: no coordinator call' + (override ? `, guard probes ${override}` : ', no staging probe') + `; first 12 of ${state.plannedSlots} slots`);
    const cfg = {devices, roles, areas, hold};
    for (let s = 0; s < Math.min(12, state.plannedSlots); s++)
      for (const a of assignSlot(cfg, s)) console.log(`  slot ${String(s).padStart(2)} ${a.device} role=${a.role} area=${a.area} persona=${a.persona} seed=${a.seed}`);
  }

  let client, projectId = 'dry-project', deviceOnline: ((device: string) => Promise<boolean>) | undefined;
  if (dry) client = new SimClient(Date.now, timing.slotMs * 0.6);
  else {
    const c = await realClient(); client = c; projectId = await c.projectId(config.project);
    deviceOnline = async device => deviceConnected(await c.listDevices(), device, Date.now());
  }
  // Server load care: the 1-minute load average against the CPU count.
  // os.loadavg(): the 1-minute load average the kernel reports (Linux and macOS).
  const load = () => ({load1: os.loadavg()[0]!, cpus: os.cpus().length});
  const probe = dry && !override
    ? async () => evaluate(baseline, Object.fromEntries(baseline.urls.map(u => [u.url, Array.from({length: 3}, () => ({ms: 1, code: 200}))])))
    : () => measure(baseline, {requests: baseline.requests, gapMs: override ? 0 : 2000, timeoutMs: 15000, urlOverride: override});

  process.once('SIGINT', () => { log('interrupted; state saved, rerun with the same --state to resume'); process.exit(130); });
  const {exitCode} = await runCampaign(state, {areas, timing, projectId, packageName: v.package!, targetId: v.target!,
    environment: 'staging-live', clearGuardStop: v['clear-guard-stop']}, {client, measure: probe, sleep, now: Date.now, log, stateFile, save: saveState, deviceOnline, load});
  return exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error('night: ' + (e as Error).message); process.exit(1); });
}

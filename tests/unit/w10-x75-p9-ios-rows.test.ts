// W10 X7.5 / X3.4: packet P9 (fixture-tier tuning cycles) and the `--ios-udid` rows of P2/P6, in PLAN mode; the
// tuning loop's injected runner (Tier F) with rejected-change cards. No device, no Flutter, no simulator.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {runOne} from '../../scripts/x10/packet.ts';
import {DEFAULT_OPTIONS, P9_CYCLES, PACKETS, h4Verdict, i5Verdict, iosGuard, p9SlotBudget} from '../../scripts/x10/packets.ts';
import {runTuning, type TuningRunMetrics} from '../../scripts/harness2/tuning-loop-v3.ts';

const root = path.resolve(import.meta.dirname, '../..');
const head = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-x75-'));
test.after(() => fs.rmSync(tmp, {recursive: true, force: true}));
const checksOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'checks.json'), 'utf8')) as {id: string; status: string; reason: string; missing?: string; bars?: string[]}[];
const UDID = 'ABCDEF01-2345-6789-ABCD-EF0123456789';

test('X7.5: P9 is a packet with a plan: locked bounds checked, cycles, index, changes, cards and rollback planned', async () => {
  assert.ok(PACKETS.includes('P9'));
  const boundsFile = path.join(root, 'scripts/harness2/w10-tuning-bounds.json');
  const before = fs.readFileSync(boundsFile);
  const r = await runOne('P9', {dryRun: true, expectSha: head, outRoot: path.join(tmp, 'p9'), quiet: true});
  assert.ok(['BLOCKED', 'PLAN'].includes(r.verdict), r.verdict);
  const by = new Map(checksOf(r.dir).map(c => [c.id, c]));
  assert.equal(by.get('p9.bounds')?.status, 'PASS', JSON.stringify(by.get('p9.bounds')));
  for (const id of ['p9.cycles', 'p9.index', 'p9.changes', 'p9.cards', 'p9.rollback']) assert.equal(by.get(id)?.status, 'PLAN', id);
  assert.deepEqual(by.get('p9.index')?.bars, ['I5']);
  assert.deepEqual(by.get('p9.changes')?.bars, ['H4']);
  const summary = fs.readFileSync(path.join(r.dir, 'summary.md'), 'utf8');
  assert.match(summary, /3 cycles/);
  assert.match(summary, /owner cards \(OD-11 safe default/);
  assert.ok(fs.readFileSync(boundsFile).equals(before), 'the bounds file is never written');
});

test('X7.5: P9 budget and verdicts: I5 needs no fall and one significant rise; H4 needs one adopted and one rejected', () => {
  assert.equal(P9_CYCLES, 3);
  assert.equal(p9SlotBudget(DEFAULT_OPTIONS.tuningGateSeeds, DEFAULT_OPTIONS.tuningEvalSeeds), 3 + 3 * (3 * 4 + 3));
  const ci = (lo: number, hi: number) => ({index: {vsPrevious: {point: (lo + hi) / 2, lo, hi}}});
  assert.deepEqual(i5Verdict([{cycle: 1, ...ci(0.9, 1.1)}, {cycle: 2, ...ci(1.05, 1.3)}, {cycle: 3, ...ci(0.95, 1.02)}]), {met: true, fell: [], rose: [2]});
  assert.equal(i5Verdict([{cycle: 1, ...ci(0.7, 0.95)}, {cycle: 2, ...ci(1.05, 1.3)}, {cycle: 3, ...ci(0.95, 1.02)}]).met, false, 'a fall fails I5');
  assert.equal(i5Verdict([{cycle: 1, ...ci(0.9, 1.1)}, {cycle: 2, ...ci(0.9, 1.1)}, {cycle: 3, ...ci(0.9, 1.1)}]).met, false, 'no significant rise fails I5');
  assert.equal(i5Verdict([{cycle: 1, ...ci(1.1, 1.2)}]).met, false, 'fewer than 3 cycles fails I5');
  const c = (adopted: boolean, verdicts: string[]) => ({adopted: adopted ? {} : null, proposals: verdicts.map(verdict => ({verdict}))});
  assert.deepEqual(h4Verdict([c(true, ['adopt', 'reject']), c(false, ['reject']), c(false, [])]), {met: true, adopted: 1, rejected: 2});
  assert.equal(h4Verdict([c(true, ['adopt']), c(true, ['adopt']), c(false, [])]).met, false, 'nothing rejected');
  assert.equal(h4Verdict([c(false, ['reject']), c(false, ['reject']), c(false, [])]).met, false, 'nothing adopted');
});

test('X7.5: the tuning loop runs on an injected (Tier F) runner: cards for adopted and rejected changes, bounds respected, defaults unchanged', async () => {
  const calls: Record<string, number>[] = [];
  // A synthetic fixture: every change away from the first run's values costs routes and plants, except a change of `l4C` (proposed in cycle 1 with the default proposal seed),
  // which finds more of both. So a gate both adopts and rejects.
  let first: Record<string, number> | undefined;
  const runner = async (values: Record<string, number>, shapes: readonly string[], seeds: readonly number[]): Promise<TuningRunMetrics[]> => {
    calls.push(values);
    first ??= {...values};
    const drift = Object.keys(first).filter(k => k !== 'l4C' && values[k] !== first![k]).length;
    const up = values.l4C !== first.l4C ? 1 : 0;
    return shapes.flatMap(shape => seeds.map(seed => ({
      shape, seed, routes: 20 + 8 * up - 8 * drift + (seed % 3), plantsFound: Math.max(0, 3 + up - drift), reachablePlants: 5, findings: 5, falseFindings: 1, simMs: 60_000,
    })));
  };
  const out = path.join(tmp, 'tuning-f');
  fs.mkdirSync(out, {recursive: true});
  const r = await runTuning({cycles: 3, gateSeeds: 3, evalSeeds: 3, shapes: ['fixture'], tier: 'F', rejectedCards: true, runner, resamples: 400}, out);
  assert.equal(r.meta.tier, 'F');
  assert.equal(r.cycles.length, 3);
  assert.ok(calls.length > 0, 'the injected runner is used (no gym slot)');
  const cards = fs.existsSync(path.join(out, 'cards')) ? fs.readdirSync(path.join(out, 'cards')) : [];
  const want = r.cycles.reduce((a, x) => a + (x.adopted ? 1 : 0) + x.proposals.filter(p => p.verdict === 'reject').length, 0);
  assert.equal(cards.length, want, `one card per decision: ${cards.join(', ')}`);
  for (const f of cards) {
    const card = JSON.parse(fs.readFileSync(path.join(out, 'cards', f), 'utf8'));
    assert.equal(card.tier, 'F');
    assert.equal(card.status, f.endsWith('-rejected.json') ? 'rejected' : 'awaiting-owner', f);
  }
  const h4 = h4Verdict(r.cycles);
  assert.ok(h4.adopted >= 1 && h4.rejected >= 1, `the synthetic fixture yields both decisions: ${JSON.stringify(h4)}; ${JSON.stringify(r.cycles.map(x => x.proposals.map(p => [p.change.key, p.verdict])))}`);
  assert.ok(cards.some(f => f.endsWith('-rejected.json')) && cards.some(f => !f.endsWith('-rejected.json')));
  const d = r.rollbackDrill;
  assert.ok(d.restoredDefaults && d.reapplied && d.outOfBoundsRefused && d.unknownRefused, JSON.stringify(d));
});

test('X3.4: P2 --ios-udid plans iOS rows (platform ios) on lane local, scrubs the UDID, and checks the grant', async () => {
  const r = await runOne('P2', {dryRun: true, expectSha: head, outRoot: path.join(tmp, 'p2'), quiet: true, iosUdid: UDID});
  assert.ok(['BLOCKED', 'PLAN'].includes(r.verdict), r.verdict);
  const checks = checksOf(r.dir);
  const by = new Map(checks.map(c => [c.id, c]));
  assert.equal(by.get('p2.ios')?.status, 'PLAN', JSON.stringify(by.get('p2.ios')));
  assert.match(fs.readFileSync(path.join(r.dir, 'summary.md'), 'utf8'), /platform ios/);
  assert.equal(by.get('grant.ios.…6789')?.status, 'PLAN');
  const ram = by.get('host.ram');
  assert.ok(ram && ram.reason !== 'no-virtual-device', 'the simulator counts as a virtual device for the 6 GiB guard');
  for (const f of fs.readdirSync(r.dir, {recursive: true}) as string[]) {
    const p = path.join(r.dir, f);
    if (fs.statSync(p).isFile()) assert.ok(!fs.readFileSync(p, 'utf8').includes(UDID), `${f} carries only the last 4 of the UDID`);
  }
  const p6 = await runOne('P6', {dryRun: true, expectSha: head, outRoot: path.join(tmp, 'p6'), quiet: true, iosUdid: UDID});
  assert.equal(checksOf(p6.dir).find(c => c.id === 'p6.ios')?.status, 'PLAN');
});

test('X3.4: iOS rows refuse lanes other than local and an AVD at the same time (BLOCKED with the missing step)', async () => {
  const o = {...DEFAULT_OPTIONS, dryRun: true, iosUdid: UDID};
  assert.equal(await iosGuard({o, devices: []}, {checkRam: false}), null);
  assert.equal((await iosGuard({o: {...o, lane: 'qa-clone'}, devices: []}, {checkRam: false}))?.reason, 'ios-lane-local-only');
  assert.equal((await iosGuard({o, devices: [{serial: 'emulator-5554', kind: 'emulator'} as any]}, {checkRam: false}))?.reason, 'one-virtual-device');
  const r = await runOne('P2', {dryRun: true, expectSha: head, outRoot: path.join(tmp, 'p2q'), quiet: true, iosUdid: UDID, lane: 'qa-clone'});
  const c = checksOf(r.dir).find(x => x.id === 'p2.ios');
  assert.equal(c?.status, 'BLOCKED');
  assert.ok(c?.missing && /lane local/.test(c.missing), JSON.stringify(c));
});

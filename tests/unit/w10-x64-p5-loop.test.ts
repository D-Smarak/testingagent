/**
 * W10 X6.4 — packet P5's case-on vs case-off arms (scoring helpers, dry-run plan) and the `realismInLoop` probe.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {probeRealismInLoop} from '../../scripts/x10/capabilities.ts';
import {H2_REALISM_NEEDED, H2_REALISM_PLANTS, p5H2Verdict, realismFindingsForMatcher, type P5PlantRow} from '../../scripts/x10/packets.ts';
import {runOne} from '../../scripts/x10/packet.ts';
import {openPlants, realismOnlyPlants} from '../../scripts/x10/policy.ts';
import {extractFindings, scoreSuiteCD} from '../../scripts/ta-bench/suite-cd.ts';

const root = path.resolve(import.meta.dirname, '../..');
const head = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-x64-p5-'));
test.after(() => fs.rmSync(tmp, {recursive: true, force: true}));

test('X6.4 probe: realismInLoop is detected by running the core loop, and says how', async () => {
  const p = await probeRealismInLoop();
  assert.equal(p.realismInLoop, true, p.realismProbe);
  assert.match(p.realismProbe, /RC01 \((passed|failed)\) through the in-app lifecycle signal/);
});

test('X6.4 P5: loop realism findings reach the frozen matcher with their case number and route; others pass unchanged', () => {
  const plant = realismOnlyPlants(openPlants(root)).find((p) => p.realismCase?.number === 1)!;
  assert.ok(plant, 'an open realism-only plant for case 1');
  const route = String(plant.route).replace(/:[A-Za-z]+/g, '1');
  const other = {probe: {surface: 'android', location: route, defectClass: 'app-crash'}, signature: 'crash-x', title: 't', severity: 'P1', status: 'failed'};
  const mapped = realismFindingsForMatcher([{signature: `realism/RC01@${route}`, probe: {location: route}} as any, other]) as any[];
  assert.deepEqual(mapped[0], {source: 'realism', realismCase: 1, route, signature: `realism/RC01@${route}`, level: 'E0'});
  assert.equal(mapped[1], other);
  const open = JSON.parse(fs.readFileSync(path.join(root, 'fixtures/ta-bench-mobile/ground-truth.json'), 'utf8'));
  const r = scoreSuiteCD({open, findings: extractFindings([{findings: [mapped[0]]}], 't'), suite: 'CD', minLevel: 'E0'});
  assert.ok(r.foundIds.includes(plant.id), `matched ${plant.id}: ${JSON.stringify(r.foundIds)}`);
});

test('X6.4 P5: the H2 verdict counts a plant only when found on every on-seed and missed on every off-seed; held-out excluded', () => {
  const row = (id: string, on: boolean[], off: boolean[], errors = 0): P5PlantRow => ({id, realismCase: 1, on, off, errors});
  const all = [true, true, true, true, true], none = [false, false, false, false, false];
  const rows = [
    row('A', all, none),
    row('B', all, none),
    row('C', [true, true, true, true, false], none), // missed once with the case on: not counted
    row('D', all, [false, false, true, false, false]), // found once without the case: not realism-only in practice
    row('E', all, none, 1), // an errored run: not counted
  ];
  const v = p5H2Verdict(rows, 5, 10);
  assert.deepEqual(v.counted, ['A', 'B']);
  assert.equal(v.heldOutExcluded, H2_REALISM_PLANTS - 10);
  assert.equal(v.status, 'FAIL', '2 + 2 held-out < 10: the bar cannot be reached');
  assert.match(v.detail, /held-out plants are excluded/);
  const eight = Array.from({length: 8}, (_, i) => row(`P${i}`, all, none));
  const v8 = p5H2Verdict(eight, 5, 10);
  assert.equal(v8.counted.length, 8);
  assert.equal(v8.status, 'PASS', `8 + 2 held-out can still reach ${H2_REALISM_NEEDED}`);
  assert.match(v8.detail, /not the bar verdict/);
});

test('X6.4 P5 dry run: the off arm is planned (no longer blocked) now that realism runs in the loop', async () => {
  const r = await runOne('P5', {dryRun: true, expectSha: head, outRoot: path.join(tmp, 'dry'), quiet: true});
  const checks = JSON.parse(fs.readFileSync(path.join(r.dir, 'checks.json'), 'utf8')) as {id: string; status: string; reason: string}[];
  const byId = new Map(checks.map((c) => [c.id, c]));
  for (const id of ['p5.h2-on', 'p5.h3-clean', 'p5.matcher-on', 'p5.h2-off', 'p5.h2-loop', 'p5.h3-loop']) assert.equal(byId.get(id)?.status, 'PLAN', `${id}: ${JSON.stringify(byId.get(id))}`);
  const caps = JSON.parse(fs.readFileSync(path.join(r.dir, 'capabilities.json'), 'utf8'));
  assert.equal(caps.realismInLoop, true, caps.realismProbe);
});

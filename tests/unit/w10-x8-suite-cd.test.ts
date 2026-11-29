import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {
  extractFindings, normalizeFinding, renderMarkdown, routeMatches, scoreSuiteCD, verifyPins, FAMILIES, type GroundTruthSet,
} from '../../scripts/ta-bench/suite-cd.ts';

/** W10 X8: the frozen Suite C/D matcher, with synthetic finding lists against the open ground truth only. */

const root = path.resolve(import.meta.dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'scripts/ta-bench/manifest.json'), 'utf8'));
const open = JSON.parse(fs.readFileSync(path.join(root, manifest.suites.C.groundTruth), 'utf8')) as GroundTruthSet;
const sha256 = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-suite-cd-'));
test.after(() => fs.rmSync(tmp, {recursive: true, force: true}));

const concrete = (r: string) => r.replace(/:[A-Za-z]+/g, 'x1');
/** A synthetic finding for a plant, the way a check family would report it (family id, concrete route, level). */
const forPlant = (id: string, level = 'E2', family?: string) => {
  const p = open.plants.find(x => x.id === id)!;
  return {family: family ?? p.family, route: concrete(p.route), signature: `${p.family}/synthetic@${concrete(p.route)}:${id.toLowerCase()}`, level};
};

test('X8 matcher: manifest pins it for Suites C and D, and the CLI pins hold at this commit', () => {
  for (const s of ['C', 'D']) {
    assert.equal(manifest.suites[s].matcher.file, 'scripts/ta-bench/suite-cd.ts');
    assert.equal(manifest.suites[s].matcher.sha256, sha256(path.join(root, 'scripts/ta-bench/suite-cd.ts')), `Suite ${s} matcher pin`);
  }
  assert.deepEqual(verifyPins().ok, true);
  assert.ok(!fs.readFileSync(path.join(root, 'scripts/ta-bench/suite-cd.ts'), 'utf8').includes('ground-truth.heldout'), 'the matcher never names the held-out file');
});

test('X8 matcher: perfect open-set findings at E2 give recall 1 per family and precision 1', () => {
  const findings = open.plants.filter(p => p.route.startsWith('/')).map(p => normalizeFinding(forPlant(p.id)));
  const r = scoreSuiteCD({open, findings, suite: 'CD'});
  assert.equal(r.plants, 24);
  assert.equal(r.recall, 1, JSON.stringify(r.missedIds));
  assert.equal(r.precision, 1);
  assert.equal(r.falseAlarms, 0);
  assert.equal(r.perFamily.length, 12);
  assert.ok(r.perFamily.every(f => f.recall === 1 && f.plants === 2));
  const c = scoreSuiteCD({open, findings, suite: 'C'});
  const d = scoreSuiteCD({open, findings, suite: 'D'});
  assert.deepEqual([c.plants, d.plants], [manifest.suites.C.counts.open, manifest.suites.D.counts.open]);
  assert.deepEqual([c.recall, d.recall, c.precision, d.precision], [1, 1, 1, 1], 'a true finding of the other suite is not a false alarm');
});

test('X8 matcher: E2+ filter, decoys and unmatched are false alarms, duplicates count once, family must agree', () => {
  const findings = [
    forPlant('TBM-01'), forPlant('TBM-01'), // duplicate signature: once
    forPlant('TBM-14', 'E1'), // below E2: not scored
    forPlant('TBM-09', 'E3'),
    {family: 'input-locale', route: '/me/settings/language', signature: 'input-locale/digits@/me/settings/language', level: 'E2'}, // decoy N05 (TBM-14 is technical text)
    {family: 'ui-backend', route: '/me/gifts/send', signature: 'ui-backend/balance-sum@/me/gifts/send', level: 'E2'}, // decoy N02
    {family: 'accessibility', route: '/admin/reports', signature: 'accessibility/x@/admin/reports', level: 'E4'}, // nothing there
    {family: 'app-crash', route: '/home', signature: 'crash:x', level: 'E2'}, // no family mapping
  ].map(f => normalizeFinding(f));
  const r = scoreSuiteCD({open, findings, suite: 'C'});
  assert.deepEqual(r.foundIds, ['TBM-01', 'TBM-09']);
  assert.equal(r.belowLevel, 1);
  assert.equal(r.scoredFindings, 6);
  assert.equal(r.truePositives, 2);
  assert.deepEqual([r.decoyHits, r.unmatched, r.unmapped, r.falseAlarms], [2, 1, 1, 4]);
  assert.deepEqual(r.decoyIds, ['TBM-N02', 'TBM-N05']);
  assert.equal(r.precision, Number((2 / 6).toFixed(4)));
  assert.equal(r.perFamily.find(f => f.family === 'ui-vs-backend')!.recall, 1, 'TBM-01 is the only Suite C plant of that family');
  const low = scoreSuiteCD({open, findings, suite: 'C', minLevel: 'E0'});
  assert.ok(low.foundIds.includes('TBM-14') && low.belowLevel === 0);
  // A wrong family on the right route never matches.
  const wrong = scoreSuiteCD({open, findings: [normalizeFinding({...forPlant('TBM-12'), family: 'accessibility'})], suite: 'C'});
  assert.deepEqual([wrong.found, wrong.falseAlarms], [0, 1]);
});

test('X8 matcher: producer vocabularies (check families, defect classes, scenario checks, realism cases) map to the 12 families', () => {
  assert.equal(normalizeFinding({family: 'technical-text', route: '/x', signature: 's'}).family, 'error-screens-technical-text');
  assert.equal(normalizeFinding({probe: {surface: 'mobile', location: '/me/wallet/top-up', defectClass: 'ui-backend-mismatch'}, signature: 's', status: 'failed'}).route, '/me/wallet/top-up');
  assert.equal(normalizeFinding({probe: {surface: 'api', location: 'POST /api/orders', defectClass: 'backend-5xx'}, signature: 's'}).route, null, 'an API op is not a route');
  assert.equal(normalizeFinding({signature: 'nav-consistency/stale@/home', route: '/home'}).family, 'same-result-after-navigation', 'family from a check signature');
  const scen = normalizeFinding({family: 'cross-device', check: 'monotonic', checkId: 'm', signature: 'monotonic:m:r', level: 'E2'});
  assert.deepEqual([scen.family, scen.signalKind, scen.route], ['cross-device', 'monotonic-status', null]);
  assert.equal(normalizeFinding({realismCase: 24, route: '/home/post/p-01', signature: 'realism/RC24@/home/post/p-01'}).family, 'same-result-after-navigation');
  assert.equal(normalizeFinding({realismCase: 7, signature: 'r'}).family, null, 'an unlisted realism case is unmapped');
  assert.equal(normalizeFinding({family: 'lifecycle', signature: 's', level: 'e3'}).level, 'E3');
  assert.equal(normalizeFinding({family: 'lifecycle', signature: 's'}).level, 'E0', 'no level: E0, never confirmed');
  assert.equal(FAMILIES.length, 12);
  // Route patterns.
  assert.equal(routeMatches('/inbox/thread/:threadId', '/inbox/thread/t-1'), true);
  assert.equal(routeMatches('/inbox/thread/:threadId', '/inbox/thread/t-1/x'), false);
  assert.equal(routeMatches('/shop/product/:productId (any argument route)', '/shop/product/5'), true);
  assert.equal(routeMatches('any', null), true);
  assert.equal(routeMatches('/inbox', null), false);
});

test('X8 matcher: a route-less scenario finding matches only one plant, by its signal kind', () => {
  const run = {scenarioId: 'tbm-message-delivery', findings: [
    {family: 'cross-device', check: 'delivery', checkId: 'delivered', severity: 'high', signature: 'delivery:delivered:TA-X8-m2', message: 'never saw', roles: ['alice', 'bob'], evidence: [], level: 'E2'},
    {family: 'cross-device', check: 'monotonic', checkId: 'm', severity: 'high', signature: 'monotonic:m:r', message: 'regressed', roles: ['alice'], evidence: [], level: 'E2'},
    {family: 'cross-device', check: 'conservation', checkId: 'c', severity: 'critical', signature: 'conservation:c:sum', message: 'sum', roles: [], evidence: [], level: 'E2'},
  ]};
  const findings = extractFindings(run);
  assert.equal(findings[0].source, 'scenario:tbm-message-delivery');
  const r = scoreSuiteCD({open, findings, suite: 'D'});
  const ids = Object.fromEntries(r.findings.map(f => [f.signature, f.plantId ?? f.outcome]));
  const byKind = (k: string) => open.plants.find(p => p.family === 'cross-device' && p.signal?.kind === k)!.id;
  assert.equal(ids['delivery:delivered:TA-X8-m2'], byKind('delivery'));
  assert.equal(ids['monotonic:m:r'], byKind('monotonic-status'));
  assert.equal(ids['conservation:c:sum'], 'unmatched', 'no conservation plant: a false alarm');
  // Explore report shape: only failed assertions are findings.
  const rep = extractFindings({assertions: [{status: 'failed', probe: {surface: 'mobile', location: '/shop', defectClass: 'a11y-violation'}, signature: 'a'}, {status: 'passed', signature: 'b'}]});
  assert.equal(rep.length, 1);
});

test('X8 matcher: held-out scoring uses the given file only, never prints plant text; the CLI refuses an unpinned file and a second scoring', () => {
  // A synthetic held-out-shaped set generated here (never the real file).
  const synthetic: GroundTruthSet = {plants: FAMILIES.map((family, i) => ({id: `SYN-${String(i + 1).padStart(2, '0')}`, family, route: `/synthetic/r${i + 1}/:id`, crossDevice: i >= 9, signal: {kind: 'synthetic'}}))};
  const findings = [
    ...synthetic.plants.slice(0, 10).map(p => normalizeFinding({family: p.family, route: concrete(p.route), signature: `${p.family}/s@${p.id}`, level: 'E2'})),
    normalizeFinding(forPlant('TBM-01')), // an open plant: true, but not held-out recall
    normalizeFinding({family: 'input-locale', route: '/me/settings/language', signature: 'decoy-n05', level: 'E2'}),
  ];
  const r = scoreSuiteCD({open, heldOut: synthetic, findings, suite: 'CD'});
  assert.equal(r.set, 'held-out');
  assert.deepEqual([r.plants, r.found], [12, 10]);
  assert.equal(r.truePositives, 11, 'the open-plant finding is a true finding');
  assert.equal(r.falseAlarms, 1);
  assert.equal(r.precision, Number((11 / 12).toFixed(4)));
  assert.ok(!r.foundIds.includes('TBM-01'));
  const md = renderMarkdown(r);
  assert.ok(md.includes('held-out set') && !md.includes('/synthetic/'), 'the markdown lists ids, never plant routes or text');

  const file = path.join(tmp, 'heldout-shaped.json');
  fs.writeFileSync(file, JSON.stringify(synthetic));
  assert.match((verifyPins({heldOutPath: file}) as any).reason, /not the pin recorded before scoring/);
  const lock = path.join(tmp, 'lock.json');
  const tsx = path.join(root, 'node_modules/.bin/tsx');
  const cli = (args: string[]) => {
    try { return {code: 0, out: execFileSync(tsx, [path.join(root, 'scripts/ta-bench/suite-cd.ts'), ...args], {cwd: root, encoding: 'utf8', stdio: 'pipe'})}; } catch (e: any) { return {code: e.status as number, out: String(e.stderr)}; }
  };
  const refused = cli(['--heldout', file, '--lock', lock, '--out', path.join(tmp, 'o1')]);
  assert.equal(refused.code, 3);
  assert.match(refused.out, /REFUSED: held-out file sha256/);
  assert.ok(!fs.existsSync(lock) && !fs.existsSync(path.join(tmp, 'o1')), 'nothing scored, nothing locked');
  // Open-set CLI run with a findings file writes JSON + MD.
  const ff = path.join(tmp, 'findings.json');
  fs.writeFileSync(ff, JSON.stringify({findings: [forPlant('TBM-12')]}));
  const ok = cli(['--findings', ff, '--suite', 'C', '--out', path.join(tmp, 'o2')]);
  assert.equal(ok.code, 0, ok.out);
  const out = JSON.parse(fs.readFileSync(path.join(tmp, 'o2/suite-cd-score.json'), 'utf8'));
  assert.deepEqual([out.found, out.precision, out.set], [1, 1, 'open']);
  assert.ok(fs.readFileSync(path.join(tmp, 'o2/suite-cd-score.md'), 'utf8').includes('| performance-memory | 1/2 |'));
  // A pre-existing lock refuses held-out scoring before the file is even hashed against the pin.
  fs.writeFileSync(lock, '{}');
  const again = cli(['--heldout', file, '--lock', lock, '--out', path.join(tmp, 'o3')]);
  assert.equal(again.code, 3);
  assert.match(again.out, /already scored/);
});

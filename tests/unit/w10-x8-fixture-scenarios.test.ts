import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {parseProject, validateScenario, ANDROID_PACKAGE_ALLOWLIST, type Scenario} from '../../packages/contracts/src/index.ts';
import {resolveExplorerProfile} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {fixtureRoutes, routeMatchesPattern} from '../../scripts/x10/policy.ts';
import {fixtureProbes, FIXTURE_PROBES} from '../../scripts/x10/fixture-probes.ts';
import {startBackend} from '../../scripts/x10/fixture.ts';
import {detectCapabilities} from '../../scripts/x10/capabilities.ts';
// @ts-ignore fixture is plain JS
import {ACCOUNTS} from '../../fixtures/ta-bench-social/server.mjs';

/** W10 X8: scenarios written for the real fixture app (57 routes) and its backend, and the fixture's target project. */

const root = path.resolve(import.meta.dirname, '../..');
const DIR = path.join(root, 'fixtures/ta-bench-mobile/scenarios');
const files = fs.readdirSync(DIR).filter(f => f.endsWith('.json')).sort();
const scenarios = files.map(f => ({f, raw: JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'))}));
const project = JSON.parse(fs.readFileSync(path.join(root, 'targets/ta-bench-mobile/project.json'), 'utf8'));

const walk = (d: string): string[] => fs.readdirSync(d, {withFileTypes: true}).flatMap(e => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const appText = [...walk(path.join(root, 'fixtures/ta-bench-mobile/lib')).filter(f => f.endsWith('.dart')), path.join(root, 'fixtures/ta-bench-social/server.mjs')]
  .map(f => fs.readFileSync(f, 'utf8')).join('\n');
const seedNames: string[] = ACCOUNTS.map((a: any) => a.name);
/** A label a scenario waits for or taps exists in the app (Dart literals) or its seed data, after removing seed names. */
const inApp = (text: string) => text.split(new RegExp(seedNames.join('|'))).map(s => s.trim()).filter(Boolean).every(part => appText.includes(part));

const stepsOf = (s: Scenario) => Object.values(s.steps).flat();
const uiTexts = (s: Scenario) => stepsOf(s).flatMap(st => {
  if (st.kind === 'waitFor') return [st.sees.text];
  if (st.kind === 'ui' && (st.step.action === 'tap' || st.step.action === 'type')) return [st.step.target?.text ?? ''];
  return [];
}).filter(t => t && !/^TA[ -]/.test(t));

test('X8 fixture scenarios: at least 4, valid, lane local only, features from the fixture Feature Map', () => {
  assert.ok(scenarios.length >= 4, `${scenarios.length} fixture scenarios`);
  const features = new Set(project.featureMap.map((f: any) => f.id));
  const kinds = new Set<string>();
  for (const {f, raw} of scenarios) {
    const v = validateScenario(raw);
    assert.ok(v.ok, `${f}: ${JSON.stringify(!v.ok && v.errors)}`);
    assert.deepEqual(v.scenario.lanes, ['local'], f);
    assert.ok(features.has(v.scenario.feature), `${f}: feature ${v.scenario.feature}`);
    assert.ok(v.scenario.roles.every(r => r.platform === 'android'), `${f}: same-worker Android pair (iOS roles run cross-worker)`);
    assert.equal(new Set(v.scenario.roles.map(r => r.account)).size, v.scenario.roles.length, `${f}: one account per role`);
    for (const c of v.scenario.checks) kinds.add(c.kind);
  }
  for (const k of ['delivery', 'order', 'exactlyOnce', 'conservation', 'nonNegative', 'singleWinner']) assert.ok(kinds.has(k), `a fixture scenario uses the ${k} check`);
});

test('X8 fixture scenarios use only the fixture app routes and labels, never an argument route opened directly', () => {
  const routes = fixtureRoutes(root);
  const argRoutes = routes.filter(r => r.needsExtra).map(r => r.pattern);
  for (const {f, raw} of scenarios) {
    const s = validateScenario(raw);
    assert.ok(s.ok);
    const gotos = stepsOf(s.scenario).flatMap(st => (st.kind === 'ui' && st.step.action === 'goto' ? [st.step.route] : []));
    assert.ok(gotos.length > 0, f);
    for (const r of gotos) {
      assert.ok(routes.some(p => routeMatchesPattern(r, p.pattern)), `${f}: ${r} is a fixture route`);
      assert.ok(!argRoutes.some(p => routeMatchesPattern(r, p)), `${f}: ${r} needs a list item; scenarios open it through its /l/ deep link`);
    }
    for (const t of uiTexts(s.scenario)) assert.ok(inApp(t), `${f}: label "${t}" exists in the fixture app or its seed data`);
    for (const c of s.scenario.checks) if (c.kind === 'singleWinner') for (const t of [c.successText, c.failureText!]) assert.ok(inApp(t), `${f}: "${t}"`);
    const probes = [...stepsOf(s.scenario).flatMap(st => (st.kind === 'captureBackend' ? [st.probe] : [])), ...s.scenario.expectations.backend.map(e => e.probe)];
    for (const p of probes) assert.ok((FIXTURE_PROBES as readonly string[]).includes(p), `${f}: probe ${p} is a reviewed fixture probe`);
  }
});

test('X8 gift scenario encodes GIFT-2 (80% credit), so the specified split is not reported as a conservation bug', () => {
  const gift = scenarios.find(s => s.raw.feature === 'wallet-gifts')!.raw;
  const split = gift.checks.find((c: any) => c.id === 'split-as-specified');
  assert.deepEqual(split.terms.map((t: any) => t.coefficient), [0.8, 1]);
  assert.equal(split.expectedSum, 0);
  assert.ok(!gift.checks.some((c: any) => c.kind === 'conservation' && c.terms.length === 2 && c.terms.every((t: any) => t.coefficient === 1) && c.expectedSum === 0),
    'no naive "balances sum to zero" check (that is decoy GIFT-2)');
});

test('X8 fixture target project: valid manifest, allowlisted pilot package, local loopback lane, m9-baseline default, w10 per job', () => {
  const p = parseProject(project);
  assert.equal(p.version, 2);
  const v: any = p.value;
  const t = v.targets.find((x: any) => x.kind === 'flutter');
  assert.deepEqual(Object.values(t.flavors).map((f: any) => f.packageName), ['internal.testingagent.pilot']);
  assert.ok((ANDROID_PACKAGE_ALLOWLIST as readonly string[]).includes('internal.testingagent.pilot'));
  const env = v.environments.find((e: any) => e.name === t.environment);
  assert.deepEqual([env.kind, new URL(env.origin).hostname, new URL(env.origin).port], ['local', '127.0.0.1', '18490']);
  assert.equal(t.explorer.profile, 'm9-baseline');
  assert.equal(resolveExplorerProfile({}, t.explorer), 'm9-baseline');
  assert.equal(resolveExplorerProfile({explorerProfile: 'w10'}, t.explorer), 'w10');
  assert.equal(t.explorer.routeCatalogCount, fixtureRoutes(root).length);
  assert.ok(t.explorer.authSteps.some((s: any) => s.kind === 'type' && s.text === '{{password}}'), 'credentials only as placeholders');
  assert.ok(!JSON.stringify(project).includes('bench-usera-1'), 'no credential value in the manifest');
});

test('X8 capabilities: the packets now see the fixture project, the Android scenario driver and fixture scenarios', async () => {
  const caps = await detectCapabilities({fullRegistry: false});
  assert.equal(caps.fixtureProject, 'targets/ta-bench-mobile/project.json');
  assert.ok(caps.scenarioDrivers.includes('android'), JSON.stringify(caps.scenarioDrivers));
  assert.ok(caps.fixtureScenarios.filter(s => s.routesInFixture && s.valid).length >= 4);
  assert.equal(caps.suiteCMatcher, true);
});

test('X8 fixture probes read the ta-bench-social backend as the role account; the sender-side probes leave its messages alone', async () => {
  const b = await startBackend('clean', 0, {frozenClock: true});
  try {
    const accounts = {userA: {email: 'usera@bench.test', password: 'bench-usera-1'}, userB: {email: 'userb@bench.test', password: 'bench-userb-1'}};
    const probes = fixtureProbes(`http://127.0.0.1:${b.port}`, accounts);
    assert.deepEqual(await probes.probe('wallet', {}, 'userA'), {balance: 500, pending: 0});
    assert.deepEqual(await probes.probe('wallet', {}, 'userB'), {balance: 300, pending: 0});
    assert.deepEqual(await probes.probe('profile', {user: 'u-b'}, 'userA'), {followerCount: 0, followingCount: 2, followedByMe: false});
    assert.deepEqual(await probes.probe('product', {product: '5'}, 'userB'), {stock: 1});
    assert.deepEqual(await probes.probe('thread-messages', {thread: 't-1'}, 'userA'), {count: 3});
    // A's last message on t-1 is its own once it sends one; probing as A never marks it read.
    const tokenA = (await (await fetch(`http://127.0.0.1:${b.port}/api/auth/sign-in`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(accounts.userA)})).json()).token;
    await fetch(`http://127.0.0.1:${b.port}/api/threads/t-1/messages`, {method: 'POST', headers: {'content-type': 'application/json', authorization: `Bearer ${tokenA}`}, body: JSON.stringify({text: 'TA-X8-probe'})});
    assert.deepEqual(await probes.probe('thread-last', {thread: 't-1'}, 'userA'), {status: 'sent', unread: false});
    assert.deepEqual(await probes.probe('thread-messages', {thread: 't-1'}, 'userA'), {count: 4});
    assert.deepEqual(await probes.probe('thread-last', {thread: 't-1'}, 'userA'), {status: 'sent', unread: false}, 'still sent: only B reading marks it read');
    await assert.rejects(probes.probe('profile', {user: '../admin'}, 'userA'), /malformed/);
    await assert.rejects(probes.probe('wallet', {}, 'admin'), /No synthetic fixture account/);
    await assert.rejects(probes.probe('secrets', {}, 'userA'), /Unknown fixture probe/);
    // A backend reset invalidates sessions: the probe signs in again.
    await b.reset({plants: 'clean'});
    assert.deepEqual(await probes.probe('wallet', {}, 'userA'), {balance: 500, pending: 0});
  } finally {
    await b.close();
  }
});

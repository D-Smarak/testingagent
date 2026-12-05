import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {flutterExplorerConfigSchema, mobileExploreInputSchema} from '../../packages/contracts/src/index.ts';
import {createExploreSession, runExploreLoop} from '../../packages/worker/src/engines/flutter/explore-core.ts';
import {resolvePlugins} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';

const PASSWORD = 'synthetic-password';
const EXPIRED = '/account/gate/expired';

async function run({returnByRecipe = false, profile = 'w10', maxSteps = 60}: {
  returnByRecipe?: boolean; profile?: 'w10' | 'm9-baseline'; maxSteps?: number;
} = {}) {
  const form = [{label: 'Password', kind: 'textField'}, {label: 'Sign in'}] as const;
  const app: FakeApp = {start: '/sign-in', screens: {
    '/sign-in': {controls: [...form, {label: 'Help'}]},
    [EXPIRED]: {controls: [...form]},
    '/home': {controls: [{label: 'Browse', to: '/browse'}]},
    '/browse': {controls: []},
    '/library': {controls: []},
  }};
  const driver = new FakeExploreDriver(app);
  const act = driver.act.bind(driver);
  let signIns = 0;
  driver.relaunch = async () => {
    driver.typed.clear();
    driver.stack = [EXPIRED];
  };
  driver.act = async (step, target, signal, ctx) => {
    const route = driver.route;
    const result = await act(step, target, signal, ctx);
    if (step.kind === 'relaunch') await driver.relaunch();
    if (step.kind === 'tap' && step.label === 'Sign in' && driver.typed.get(`${route}|Password`) === PASSWORD) {
      driver.stack = ['/home'];
      if (++signIns === 2) app.screens['/home'].controls.push({label: 'Open library', to: '/library'});
    }
    return result;
  };
  const dir = mkdtempSync(path.join(tmpdir(), 'ta-w10-reauth-'));
  try {
    const session = createExploreSession({
      job: {id: 'w10-reauth', input: {}, project: {config: {}}},
      input: mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'a'.repeat(64),
        strategy: 'rule', authenticate: true, unauthPrePassSteps: 0}),
      cfg: flutterExplorerConfigSchema.parse({enabled: true, authRoutePrefixes: ['/sign-in', '/account/gate'],
        returnByRecipe: returnByRecipe ? {stallSteps: 3} : false, authSteps: [
          {kind: 'type', field: 'Password', text: '{{password}}'}, {kind: 'tap', text: 'Sign in'},
        ]}),
      ctx: {}, profile, plugins: resolvePlugins(profile, driver), dir, deviceProfile: 'fake', screen: driver.screen,
      runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps, maxMinutes: 1, goals: [], creds: {password: PASSWORD}, initialDisplayMode: '1x-light',
      resetForAuth: async () => assert.fail('session recovery must not clear the app'),
    });
    const result = await runExploreLoop(session);
    assert.equal(result.bootstrapSucceeded, true);
    assert.equal(result.bootstrapStepsExecuted, 2);
    const exploration = session.trace.slice(result.exploreStartStep);
    assert.equal(exploration.length, maxSteps);
    return exploration;
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

for (const returnByRecipe of [false, true]) {
  const recovery = returnByRecipe ? 'recipe' : 'rule';
  test(`w10 re-authenticates once after a ${recovery} relaunch lands on the sign-in screen`, async () => {
    const trace = await run({returnByRecipe});
    const logout = trace.findIndex(step => step.toRoute === EXPIRED);
    assert.ok(logout > 0);
    assert.equal(trace[logout].source, recovery);
    assert.equal(trace[logout].action.kind, 'relaunch');
    assert.ok(trace.slice(logout + 1).some(step => step.action.kind === 'relaunch' && step.toRoute === EXPIRED), 'session expires again');
    const reauth = trace.filter(step => step.source === 'bootstrap');
    assert.deepEqual(reauth.map(step => [step.fromRoute, step.action.kind, step.toRoute]), [
      [EXPIRED, 'type', EXPIRED], [EXPIRED, 'tap', '/home'],
    ]);
    assert.equal(trace[logout + 1], reauth[0]);
    assert.ok(!JSON.stringify(reauth).includes(PASSWORD));
    assert.ok(trace.slice(logout + 3).some(step => step.source === 'rule' && step.toRoute === '/library'));
  });
}

test('m9-baseline never replays the bootstrap after expiry', async () => {
  const trace = await run({profile: 'm9-baseline'});
  assert.ok(trace.some(step => step.action.kind === 'relaunch' && step.toRoute === EXPIRED));
  assert.ok(trace.every(step => step.source !== 'bootstrap'));
});

test('recovery stays within the remaining exploration step budget', async () => {
  const trace = await run({maxSteps: 20});
  const logout = trace.findIndex(step => step.toRoute === EXPIRED);
  assert.ok(logout >= 0 && trace[logout + 2]?.source === 'bootstrap');
  const short = await run({maxSteps: logout + 2});
  assert.equal(short.at(-2)?.action.kind, 'relaunch');
  assert.equal(short.at(-1)?.source, 'bootstrap');
  assert.equal(short.at(-1)?.action.kind, 'type');
});

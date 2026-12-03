/**
 * W10 X6.4 — a small fake app for the realism-in-the-loop tests, and a deterministic trace runner.
 *
 * `/me/edit` holds a planted realism-only defect: when the app is paused and resumed (the in-app lifecycle signal),
 * the typed field is replaced by the saved value (empty). Plain exploration (typing, tapping, back) never shows it;
 * only realism case RC01 (background and resume in the middle of a form) does.
 *
 * `traceRun` runs the real core loop (`explore-core.ts`) against `FakeExploreDriver` and returns the run's trace,
 * step assertions and routes as one JSON string. Callers freeze `Date` so the string is byte-for-byte comparable;
 * `tests/fixtures/w10-x64-trace-golden.json` holds the strings produced by the code before X6.4 (commit 60f787d).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {flutterExplorerConfigSchema, mobileExploreInputSchema, type ExplorerProfile} from '../../packages/contracts/src/index.ts';
import {createExploreSession, runExploreLoop, type ExploreCoreOptions} from '../../packages/worker/src/engines/flutter/explore-core.ts';
import {resolvePlugins, type ExplorePlugins} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {createGym, type Gym} from '../../packages/worker/src/gym/gym-driver.ts';
import {cachedShape} from '../../scripts/ta-bench/gym/shapes.ts';

export const realismApp: FakeApp = {
  start: '/home',
  screens: {
    '/home': {controls: [{label: 'Me', to: '/me'}, {label: 'Shop', to: '/shop'}, {label: 'Refresh'}], text: ['Welcome']},
    '/me': {controls: [{label: 'Edit profile', to: '/me/edit'}, {label: 'Wallet', to: '/me/wallet'}]},
    '/me/edit': {controls: [{label: 'Display name', kind: 'textField'}, {label: 'Save', to: '/me'}], clearOnResume: true},
    '/me/wallet': {controls: [{label: 'Top up', to: '/me/wallet/top-up'}]},
    '/me/wallet/top-up': {controls: [{label: 'Amount', kind: 'textField'}, {label: 'Confirm'}]},
    '/shop': {controls: [{label: 'Item one', to: '/shop/item'}, {label: 'Cart', to: '/shop/cart'}]},
    '/shop/item': {controls: [{label: 'Add to cart'}]},
    '/shop/cart': {controls: [{label: 'Checkout'}]},
  },
};

export type TraceRunOptions = {
  profile: ExplorerProfile;
  /** Extra explorer config (e.g. `realism`); parsed by the real schema. */
  cfg?: Record<string, unknown>;
  seed?: number;
  maxSteps?: number;
  plugins?: Partial<Omit<ExplorePlugins, 'driver'>>;
  driver?: FakeExploreDriver;
  /** Action geometry when the driver has no `screen` (the gym). */
  screen?: {width: number; height: number};
  /** Extra core options (X6.4 adds `realism`). Typed loosely so the pre-X6.4 code can run this file too. */
  extra?: Record<string, unknown>;
};

/** The same core loop over the `ta-gym` simulator (frozen shape `shapeName`, driver seed = run seed). */
export async function gymTraceRun(o: Omit<TraceRunOptions, 'driver'> & {shapeName?: string}): Promise<{json: string; session: ReturnType<typeof createExploreSession>; gym: Gym}> {
  const seed = o.seed ?? 7;
  const gym = createGym(cachedShape((o.shapeName ?? 'wide-tab') as Parameters<typeof cachedShape>[0]), seed);
  const r = await traceRun({...o, seed, driver: gym.driver as unknown as FakeExploreDriver, screen: gym.shape.screen});
  return {json: r.json, session: r.session, gym};
}

export async function traceRun(o: TraceRunOptions): Promise<{json: string; driver: FakeExploreDriver; session: ReturnType<typeof createExploreSession>}> {
  const driver = o.driver ?? new FakeExploreDriver(realismApp, 'fake-x64');
  const maxSteps = o.maxSteps ?? 30;
  const input = mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-000000000064', buildSha256: 'b'.repeat(64), strategy: 'rule', authenticate: false, seed: o.seed ?? 7});
  const cfg = flutterExplorerConfigSchema.parse({enabled: true, maxSteps, maxMinutes: 2, ...(o.cfg ?? {})});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-x64-'));
  try {
    const options: ExploreCoreOptions = {
      job: {id: 'w10-x64', input: {}, project: {config: {}}},
      input, cfg, ctx: {}, profile: o.profile,
      plugins: resolvePlugins(o.profile, driver, o.plugins ?? {}),
      dir, deviceProfile: 'fake-400x800dp', screen: o.screen ?? driver.screen,
      runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps, maxMinutes: 2,
      goals: [], creds: {}, initialDisplayMode: '1x-light',
      ...(o.extra ?? {}),
    } as ExploreCoreOptions;
    const s = createExploreSession(options);
    await runExploreLoop(s);
    const json = JSON.stringify({trace: s.trace, assertions: s.stepAssertions, routes: [...s.graph.routes], states: s.graph.states.size, acted: driver.acted});
    return {json, driver, session: s};
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

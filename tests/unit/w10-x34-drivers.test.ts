import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import fc from 'fast-check';
import {REWARD_EVENT_KINDS, RewardMemory, type RewardEventKind} from '../../packages/contracts/src/reward.ts';
import type {BridgeNode, BridgeStepSnapshot} from '../../packages/worker/src/android/flutter-bridge.ts';
import {BLACK_BOX_SWIPE_MS, BlackBoxExploreDriver, nearestSwipeMs, parseUiautomatorNodes, type BlackBoxTransport} from '../../packages/worker/src/engines/flutter/explore-driver-blackbox.ts';
import {apiPathShape, CompanionExploreDriver, iosSessionTransport, type CompanionBridgeLike, type CompanionTransport} from '../../packages/worker/src/engines/flutter/explore-driver-companion.ts';
import {DRIVER_LEDGER_SOURCES, exploreDirect, ledgerKindsFromDriver} from '../../packages/worker/src/engines/flutter/explore-direct.ts';
import {buildW10PluginSet} from '../../packages/worker/src/engines/flutter/explore-w10.ts';
import type {PlatformNode} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {iosCoreRunInputs, parseIosExploreArgs} from '../../scripts/ios-explore.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-x34-'));
test.after(() => fs.rmSync(tmp, {recursive: true, force: true}));
let runN = 0;
const outDir = () => path.join(tmp, `run-${++runN}`);

// ---------------------------------------------------------------------------------------------------------------
// A tiny real PNG per route (grayscale stripes), so the core loop's perceptual hash (X3.2) can decode it.
// ---------------------------------------------------------------------------------------------------------------

function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}
function stripesPng(seed: number, w = 32, h = 32): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const rows: Buffer[] = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(w + 1);
    for (let x = 0; x < w; x++) row[1 + x] = ((x * (seed % 7 + 1) + y * (seed % 5 + 2) + seed * 37) % 256) & 0xff;
    rows.push(row);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------------------------------------------
// Fake companion app: screens with controls; the transport is the "process", the bridge is the companion.
// ---------------------------------------------------------------------------------------------------------------

type Control = {label: string; kind?: 'button' | 'textField'; to?: string; crash?: boolean; api?: string; error?: string; requires?: Record<string, string>};
type Screen = {controls: Control[]; text?: string[]; errorScreen?: boolean};
type App = {start: string; screens: Record<string, Screen>; startStack?: string[]};

const DPR = 3;
const VIEW = {width: 390, height: 844};
const rectOf = (i: number): [number, number, number, number] => [60, 480 + i * 270, 1110, 672 + i * 270];

class FakeCompanion {
  stack: string[];
  alive = false;
  launches = 0;
  log: string[] = [];
  clock = {t: 0};
  readonly typed = new Map<string, string>();
  focused?: string;
  constructor(readonly app: App) { this.stack = [...(app.startStack ?? [app.start])]; }
  get route() { return this.stack.at(-1)!; }

  nodes(): BridgeNode[] {
    const s = this.app.screens[this.route];
    const text = (s.text ?? []).map((label, i): BridgeNode => ({id: 900 + i, label, hint: '', identifier: '', rect: [60, 200 + i * 80, 1110, 260 + i * 80], textField: false, focused: false, button: false, enabled: true, obscured: false, tap: false}));
    return [...text, ...s.controls.map((c, i): BridgeNode => ({
      id: i + 1, label: c.kind === 'textField' ? '' : c.label, hint: c.kind === 'textField' ? c.label : '', identifier: '',
      value: c.kind === 'textField' ? this.typed.get(`${this.route}|${c.label}`) ?? '' : undefined,
      rect: rectOf(i), textField: c.kind === 'textField', focused: false, button: c.kind !== 'textField', enabled: true, obscured: false, tap: c.kind !== 'textField',
    }))];
  }

  bridge(): CompanionBridgeLike {
    const self = this;
    let rpc = 0;
    const guard = () => { if (!self.alive) throw Error('VM service connection closed'); rpc++; };
    const health = () => {
      const s = self.app.screens[self.route];
      return {route: self.route, devicePixelRatio: DPR, viewport: VIEW, nodesVisited: 10, activeSpinners: {count: 0, samples: []}, clippedTexts: {count: 0, samples: []},
        brokenImages: {count: 0, samples: []}, rawErrorTexts: {count: 0, samples: []}, displayOverrides: {textScale: null, brightness: null},
        errorScreen: Boolean(s.errorScreen), errorWidgets: {count: s.errorScreen ? 1 : 0, samples: []}};
    };
    return {
      get rpcCalls() { return rpc; },
      async stepSnapshot(opts = {}) {
        guard();
        const snap: BridgeStepSnapshot = {route: self.route, devicePixelRatio: DPR, nodes: self.nodes(), viewport: VIEW, lifecycleResumed: true, timestampMs: self.clock.t,
          ime: {shown: false, insetBottom: 0, physicalWidth: VIEW.width * DPR, physicalHeight: VIEW.height * DPR}, via: 'batched', rpcCount: 1,
          ...(opts.uiHealth ? {uiHealth: health()} : {})};
        return snap;
      },
      async tap(_x, y) {
        guard();
        self.clock.t += 15_000;
        const s = self.app.screens[self.route];
        const c = s.controls.find((_, i) => y >= rectOf(i)[1] && y <= rectOf(i)[3]);
        if (!c) return {ok: true, route: self.route};
        if (c.kind === 'textField') { self.focused = `${self.route}|${c.label}`; return {ok: true, route: self.route}; }
        if (c.requires && Object.entries(c.requires).some(([f, v]) => self.typed.get(`${self.route}|${f}`) !== v)) return {ok: true, route: self.route};
        if (c.api) self.log.push(`flutter: ${c.api}`);
        if (c.error) self.log.push(`TA_FLUTTER_ERROR ${c.error}`);
        if (c.crash) { self.alive = false; return {ok: true}; }
        if (c.to) self.stack.push(c.to);
        return {ok: true, route: self.route};
      },
      async swipe() { guard(); self.clock.t += 15_000; return {ok: true, route: self.route}; },
      async back() { guard(); self.clock.t += 15_000; const popped = self.stack.length > 1; if (popped) self.stack.pop(); return {ok: true, popped, route: self.route}; },
      async enterText(text) { guard(); if (self.focused) self.typed.set(self.focused, text); return {entered: true, accepted: true, length: text.length}; },
      async screenshot() { guard(); return {ok: true, format: 'png' as const, width: 32, height: 32, route: self.route, png: stripesPng(Object.keys(self.app.screens).indexOf(self.route) * 11 + 3)}; },
      async logs(since = 0) { guard(); const lines = self.log.slice(since).map((text, i) => ({seq: since + i, atMs: self.clock.t, text})); return {next: self.log.length, dropped: 0, lines}; },
      async frames(since = 0) { guard(); return {next: since + 2, frames: [{seq: since, buildUs: 4000, rasterUs: 5000, totalUs: 9000}, {seq: since + 1, buildUs: 30_000, rasterUs: 9000, totalUs: 39_000}]}; },
      async navigate(location) { guard(); if (!self.app.screens[location]) return {navigated: false, requested: location, route: self.route, error: 'unknown'}; self.stack.push(location); return {navigated: true, requested: location, route: location}; },
      async uiHealth() { guard(); return health(); },
    };
  }

  transport(): CompanionTransport {
    const self = this;
    return {
      deviceId: 'SIM-0000-AAAA-1234',
      get alive() { return self.alive; },
      async start() { self.alive = true; self.launches++; self.clock.t += 5000; self.stack = [...(self.app.startStack ?? [self.app.start])]; self.log = []; return self.bridge(); },
      async stop() { self.alive = false; },
    };
  }
}

const shop: App = {
  start: '/home',
  screens: {
    '/home': {controls: [{label: 'Cart', to: '/cart', api: 'GET https://api.bench.test/api/v1/cart/42 200'}, {label: 'Profile', to: '/profile'}, {label: 'Noop'}, {label: 'Explode', crash: true}], text: ['Welcome']},
    '/cart': {controls: [{label: 'Checkout', to: '/checkout', api: 'POST /api/v1/orders 201', error: 'RangeError (index): Invalid value'}, {label: 'Coupon', kind: 'textField'}]},
    '/checkout': {controls: [{label: 'Done', to: '/home'}]},
    '/profile': {controls: [{label: 'Settings'}], errorScreen: true},
  },
};

function companion(app: App = shop) {
  const fake = new FakeCompanion(app);
  const driver = new CompanionExploreDriver(fake.transport(), {denyRegex: /delete|logout/i, sleep: async (ms) => { fake.clock.t += ms; }, now: () => fake.clock.t, settleMs: 600});
  return {fake, driver};
}

// ---------------------------------------------------------------------------------------------------------------
// Fake black-box OS surface: accessibility nodes, OS input, process ids.
// ---------------------------------------------------------------------------------------------------------------

class FakeOs {
  stack: string[];
  pid = 100;
  running = false;
  clock = {t: 0};
  swipes: number[] = [];
  constructor(readonly app: App) { this.stack = [app.start]; }
  get route() { return this.stack.at(-1)!; }
  nodes(): PlatformNode[] {
    const s = this.app.screens[this.route];
    return [
      ...(s.text ?? []).map((t, i): PlatformNode => ({box: {left: 20, top: 100 + i * 40, right: 700, bottom: 130 + i * 40}, labels: [t], className: 'android.widget.TextView', focused: false})),
      ...s.controls.map((c, i): PlatformNode => ({box: {left: 40, top: 300 + i * 160, right: 680, bottom: 420 + i * 160}, labels: [c.label], className: c.kind === 'textField' ? 'android.widget.EditText' : 'android.widget.Button', focused: false})),
    ];
  }
  transport(): BlackBoxTransport {
    const self = this;
    const ctl = (y: number) => self.app.screens[self.route].controls.find((_, i) => y >= 300 + i * 160 && y <= 420 + i * 160);
    return {
      deviceId: 'emulator-5554',
      async displaySize() { return {width: 720, height: 1280}; },
      async nodes() { return self.running ? self.nodes() : []; },
      async keyboard() { return {shown: false}; },
      async screenshot() { return self.running ? stripesPng(Object.keys(self.app.screens).indexOf(self.route) * 13 + 5) : undefined; },
      async tap(_x, y) {
        self.clock.t += 15_000;
        const c = ctl(y);
        if (c?.crash) { self.running = false; return; }
        if (c?.to) self.stack.push(c.to);
      },
      async longPress() { self.clock.t += 15_000; },
      async swipe(_f, _t, ms) { self.swipes.push(ms); self.clock.t += 15_000; },
      async back() { self.clock.t += 15_000; if (self.stack.length > 1) self.stack.pop(); },
      async typeText(text) { return /^[A-Za-z0-9 @._+,:=/-]{1,256}$/.test(text); },
      async foreground() { return self.running; },
      async processId() { return self.running ? String(self.pid) : undefined; },
      async launch() { self.running = true; self.pid++; self.clock.t += 5000; self.stack = [self.app.start]; },
    };
  }
}

function blackBox(app: App = shop) {
  const fake = new FakeOs(app);
  const driver = new BlackBoxExploreDriver(fake.transport(), {denyRegex: /delete|logout/i, sleep: async (ms) => { fake.clock.t += ms; }, now: () => fake.clock.t});
  return {fake, driver};
}

/** A started driver of either new kind over its fake transport. */
async function startedDriver(kind: 'companion' | 'black-box', app: App = shop) {
  if (kind === 'companion') { const c = companion(app); await c.driver.start(); return c.driver; }
  const b = blackBox(app);
  await b.fake.transport().launch();
  return b.driver;
}

// ---------------------------------------------------------------------------------------------------------------
// I1: the ledger covers every event kind on the companion and black-box drivers.
// ---------------------------------------------------------------------------------------------------------------

test('I1 coverage map: every ledger event kind is classified, and the drivers feed exactly the driver-sourced ones', () => {
  assert.deepEqual(Object.keys(DRIVER_LEDGER_SOURCES).sort(), [...REWARD_EVENT_KINDS].sort());
  const companionKinds = ledgerKindsFromDriver('companion');
  const blackBoxKinds = ledgerKindsFromDriver('black-box');
  // The black box has no network tap: API operations come only from drivers with one.
  assert.ok(companionKinds.includes('new-api-op-run') && !blackBoxKinds.includes('new-api-op-run'));
  for (const k of ['new-cell', 'new-route-run', 'novel-screenshot', 'candidate-finding-e0', 'no-change', 'left-app', 'productive-minute', 'idle-minute'] as RewardEventKind[]) {
    assert.ok(companionKinds.includes(k) && blackBoxKinds.includes(k), k);
  }
});

for (const kind of ['companion', 'black-box'] as const) {
  test(`I1 ${kind} driver: a w10 run pays the ledger for every driver-sourced event kind; every other kind is accepted by the same ledger`, async () => {
    const driver = await startedDriver(kind);
    const r = await exploreDirect({driver, profile: 'w10', seed: 3, maxSteps: 45, maxMinutes: 2, outDir: outDir(), denyActionPattern: 'delete|logout', sampleInputs: ['bench']});
    assert.ok(r.reward, 'the run closed the ledger');
    const byKind = r.reward!.byKind;
    const missing = ledgerKindsFromDriver(kind).filter((k) => !(byKind[k]?.events > 0));
    assert.deepEqual(missing, [], `driver-sourced kinds the run never produced: ${missing.join(', ')}; got ${JSON.stringify(Object.fromEntries(Object.entries(byKind).filter(([, v]) => v.events)))}`);
    const summed = Object.values(byKind).reduce((a, v) => a + v.paid, 0);
    assert.ok(Math.abs(summed - r.reward!.total) < 1e-9, `per-kind payments add up to the total (${summed} vs ${r.reward!.total})`);
    assert.equal(r.w10!.info.profile, 'w10');
    assert.equal(r.platform, kind === 'companion' ? 'ios' : 'black-box');
    // The same ledger (built for this driver kind) handles every remaining kind (they come from the loop, the reproducer, the board or scenarios).
    const set = buildW10PluginSet({driverKind: kind, seed: 1});
    for (const k of REWARD_EVENT_KINDS) {
      const paid = set.reward.observe({kind: k, step: 1, source: 'ledger', key: `k-${k}`, route: '/a', via: 'tap', atMs: 1000});
      assert.ok(Number.isFinite(paid), k);
    }
    for (const k of REWARD_EVENT_KINDS.filter((x) => !x.endsWith('-minute'))) assert.equal(set.reward.ledger.summary().byKind[k].events, 1, `${k} recorded on the ${kind} ledger`);
    // Driver defects reach the step assertions (and the frozen matcher's input).
    const classes = new Set(r.findings.map((f) => f.probe.defectClass));
    assert.ok(classes.has(kind === 'companion' ? 'app-exit' : 'app-process-death'), [...classes].join(','));
    if (kind === 'companion') assert.ok(classes.has('flutter-error') && classes.has('technical-text'), [...classes].join(','));
  });
}

test('companion driver: observation geometry, API op shapes, frames, relaunch after an exit, unsupported steps reported', async () => {
  const {driver, fake} = companion();
  await driver.start();
  const o = await driver.observe();
  assert.deepEqual(o.screen, {width: 1170, height: 2532});
  assert.equal(o.route, '/home');
  assert.ok(o.actions.some((a) => a.label === 'Cart') && o.healthProbe && o.healthSnapshot);
  const cart = o.actions.find((a) => a.label === 'Cart')!;
  const r = await driver.act({kind: 'tap', actionId: cart.id, label: 'Cart', center: cart.center}, cart, undefined, {route: '/home', stateId: o.stateId});
  assert.deepEqual(r.apiOps, [{method: 'GET', pathShape: '/api/v1/cart/:id', status: 200, ms: 0}]);
  assert.equal(r.inputVia, 'bridge');
  assert.equal(fake.route, '/cart');
  assert.ok(driver.stats.frames >= 2 && driver.stats.jankOver32ms >= 1);
  const link = await driver.act({kind: 'open-link', url: 'tapilot://open/x'} as any, undefined);
  assert.equal(link.performed, false);
  assert.match(link.reason ?? '', /not offered/);
  await driver.act({kind: 'back', count: 1}, undefined);
  const home = await driver.observe();
  const boom = home.actions.find((a) => a.label === 'Explode')!;
  const crash = await driver.act({kind: 'tap', actionId: boom.id, label: 'Explode', center: boom.center}, boom, undefined, {route: '/home', stateId: home.stateId});
  assert.equal(crash.leftApp, true);
  assert.equal(crash.defects?.[0].defectClass, 'app-exit');
  assert.equal(fake.alive, true, 'the driver relaunched the app');
  assert.equal(driver.stats.appExits, 1);
  assert.equal(apiPathShape('/api/v1/users/12/posts/0f3e9a1b2c3d4e5f6a7b'), '/api/v1/users/:id/posts/:id');
  // The C6 session is wrapped without importing the mac-lab path.
  const t = iosSessionTransport({udid: 'U-1', alive: true, start: async () => fake.bridge(), stop: async () => {}});
  assert.equal(t.deviceId, 'U-1');
  assert.equal(t.alive, true);
});

test('black-box driver: no route, OS swipe durations on the broker allowlist, process death detected, text it cannot type is reported', async () => {
  const {driver, fake} = blackBox();
  await fake.transport().launch();
  const o = await driver.observe();
  assert.equal(o.route, null);
  assert.equal(o.healthProbe, undefined);
  assert.ok(o.actions.some((a) => a.label === 'Cart'));
  await driver.act({kind: 'scroll', direction: 'DOWN'}, undefined);
  assert.ok(fake.swipes.every((ms) => (BLACK_BOX_SWIPE_MS as readonly number[]).includes(ms)));
  assert.equal(nearestSwipeMs(500), 350);
  assert.equal(nearestSwipeMs(700), 650);
  assert.equal(nearestSwipeMs(2000), 750);
  const boom = o.actions.find((a) => a.label === 'Explode')!;
  const crash = await driver.act({kind: 'tap', actionId: boom.id, label: 'Explode', center: boom.center}, boom);
  assert.equal(crash.leftApp, true);
  assert.equal(crash.defects?.[0].defectClass, 'app-process-death');
  assert.equal(fake.running, true);
  const typed = await driver.act({kind: 'type', actionId: 'x', label: 'Coupon', center: [100, 360], text: 'नमस्ते', isSecret: false}, undefined);
  assert.equal(typed.inputAccepted, false);
  assert.match(typed.reason ?? '', /cannot type/);
  const nodes = parseUiautomatorNodes('<hierarchy><node text="Go &amp; buy" package="internal.testingagent.pilot" class="android.widget.Button" bounds="[0,0][100,100]" focused="false"/><node text="Other" package="com.other" bounds="[0,0][9,9]"/></hierarchy>', 'internal.testingagent.pilot');
  assert.deepEqual(nodes.map((n) => n.labels[0]), ['Go & buy']);
});

test('m9-baseline on the companion driver: the frozen no-op plug-ins (no reward, no ledger summary)', async () => {
  const {driver} = companion();
  await driver.start();
  const r = await exploreDirect({driver, profile: 'm9-baseline', seed: 3, maxSteps: 12, maxMinutes: 1, outDir: outDir()});
  assert.equal(r.reward, undefined);
  assert.equal(r.w10, undefined);
  assert.equal(r.session.w10.rewardTotal, 0);
  assert.ok(r.tapRoutes.length >= 2, r.tapRoutes.join(' '));
});

// ---------------------------------------------------------------------------------------------------------------
// The I1 property tests, end to end through each new driver, the core loop and the ledger: degenerate behaviour on
// known ground earns nothing. (`TA_I1_RUNS` raises the run count for an evidence run.)
// ---------------------------------------------------------------------------------------------------------------

const runs = {numRuns: Math.max(6, Math.round(Number(process.env.TA_I1_RUNS ?? 40) / 4)), seed: 20261203};

const staticApp: App = {start: '/still', screens: {'/still': {controls: [{label: 'Noop'}], text: ['Nothing happens']}}};
const toggleApp: App = {start: '/a', screens: {'/a': {controls: [{label: 'To B', to: '/b'}]}, '/b': {controls: [{label: 'To A', to: '/a'}]}}};
const crashApp: App = {start: '/home', screens: {'/home': {controls: [{label: 'Explode', crash: true}]}}};

/**
 * Known ground, as in the ledger's own I1 tests: a second pass over the same build with the same ledger memory and run
 * identity (the first pass legitimately paid for the cells, routes and shots it discovered).
 */
async function knownGroundTotal(kind: 'companion' | 'black-box', app: App, seed: number, steps: number): Promise<number> {
  const memory = new RewardMemory();
  const runId = `known-ground-${kind}-${seed}`;
  const once = async () => {
    const driver = await startedDriver(kind, app);
    return exploreDirect({driver, profile: 'w10', seed, maxSteps: steps, maxMinutes: 1, outDir: outDir(), rewardMemory: memory, runId, buildId: 'b'.repeat(64)});
  };
  await once(); // first visit pays for the ground it discovers
  const again = await once();
  return again.reward!.total;
}

for (const kind of ['companion', 'black-box'] as const) {
  test(`I1 properties on the ${kind} driver: screenshot spam / idling, toggling and crash loops earn <= 0 on known ground`, async () => {
    await fc.assert(fc.asyncProperty(fc.integer({min: 1, max: 1000}), fc.integer({min: 5, max: 30}), async (seed, steps) => (await knownGroundTotal(kind, staticApp, seed, steps)) <= 0), runs);
    await fc.assert(fc.asyncProperty(fc.integer({min: 1, max: 1000}), fc.integer({min: 5, max: 30}), async (seed, steps) => (await knownGroundTotal(kind, toggleApp, seed, steps)) <= 0), runs);
    await fc.assert(fc.asyncProperty(fc.integer({min: 1, max: 1000}), fc.integer({min: 5, max: 20}), async (seed, steps) => (await knownGroundTotal(kind, crashApp, seed, steps)) <= 0), runs);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// scripts/ios-explore.ts: the legacy C6 explorer stays the default; `--profile` runs the core loop on synthetic lanes.
// ---------------------------------------------------------------------------------------------------------------

test('ios-explore: no --profile keeps the C6 explorer; --profile runs the core loop and refuses staging-live', () => {
  const base = ['--udid', 'U', '--bundle-id', 'internal.testingagent.pilot', '--kind', 'simulator'];
  assert.equal(parseIosExploreArgs([...base, '--lane', 'staging-live']).mode, 'c6');
  const core = parseIosExploreArgs([...base, '--lane', 'local', '--profile', 'w10', '--rank-levels', 'L2,L3', '--human', 'human']);
  assert.equal(core.mode, 'core');
  assert.equal(core.profile, 'w10');
  assert.deepEqual(core.rankLevels, ['L2', 'L3']);
  assert.equal(core.humanMode, 'human');
  assert.equal(parseIosExploreArgs([...base, '--lane', 'qa-clone', '--profile', 'm9-baseline']).mode, 'core');
  assert.throws(() => parseIosExploreArgs([...base, '--lane', 'staging-live', '--profile', 'w10']), /synthetic lanes only/);
  assert.throws(() => parseIosExploreArgs([...base, '--lane', 'local', '--profile', 'w10', '--rank-levels', 'L9']), /rank level/);
});

test('ios-explore: --auth is gone with the fixture app (D-43); core mode uses the project deny list and no sign-in', async () => {
  const base = ['--udid', 'SIM-1', '--bundle-id', 'internal.testingagent.pilot', '--kind', 'simulator', '--lane', 'local'];
  assert.throws(() => parseIosExploreArgs([...base, '--profile', 'w10', '--auth', 'fixture']));
  const plain = await iosCoreRunInputs('logout');
  assert.deepEqual([plain.authenticate, plain.denyActionPattern], [false, 'logout']);
});

/** A synthetic sign-in recipe (the shape the retired fixture harness used; placeholders resolve from the run's creds). */
const SYNTH_AUTH_STEPS = [
  {kind: 'waitRoute', route: '/sign-in', timeoutMs: 12000},
  {kind: 'type', field: 'Email', text: '{{email}}', waitMs: 400},
  {kind: 'type', field: 'Password', text: '{{password}}', waitMs: 400},
  {kind: 'hideKeyboard', waitMs: 400},
  {kind: 'tap', text: 'Sign in', waitMs: 2500},
  {kind: 'waitRoute', route: '/home', timeoutMs: 12000},
];
const SYNTH_ACCOUNT = {email: 'synthetic-a@example.test', password: 'synthetic-pass-1'};

test('companion driver: a sign-in bootstrap with a synthetic account runs before exploring, and the deny list holds', async () => {
  // A small app: /sign-in sits on top of /onboarding (the bridge's back would pop it), and "Sign in" only
  // leaves when both fields hold the account's values.
  const {email, password} = SYNTH_ACCOUNT;
  const app: App = {
    start: '/sign-in', startStack: ['/onboarding', '/sign-in'],
    screens: {
      '/onboarding': {controls: [{label: 'Get started', to: '/sign-in'}]},
      '/sign-in': {controls: [{label: 'Email', kind: 'textField'}, {label: 'Password', kind: 'textField'}, {label: 'Sign in', to: '/home', requires: {Email: email, Password: password}}]},
      '/home': {controls: [{label: 'Feed', to: '/feed'}, {label: 'Me', to: '/me'}]},
      '/feed': {controls: [{label: 'Post', to: '/feed/post'}]},
      '/feed/post': {controls: []},
      '/me': {controls: [{label: 'Log out', to: '/sign-in'}]},
    },
  };
  const run = {denyActionPattern: 'delete|remove|logout|sign out|log out', sampleInputs: ['TA test', '42'], authenticate: true as const,
    authSteps: SYNTH_AUTH_STEPS as any[], authRoutePrefixes: ['/onboarding', '/sign-in'], creds: {...SYNTH_ACCOUNT}};
  const fake = new FakeCompanion(app);
  const driver = new CompanionExploreDriver(fake.transport(), {denyRegex: new RegExp(run.denyActionPattern, 'i'), settleMs: 0, sleep: async () => {}, now: () => fake.clock.t});
  await driver.start();
  const r = await exploreDirect({driver, profile: 'w10', seed: 7, maxSteps: 30, maxMinutes: 30, outDir: outDir(), ...run});
  assert.equal(r.bootstrapSucceeded, true, 'the sign-in bootstrap reached /home');
  assert.equal(fake.typed.get('/sign-in|Email'), email);
  assert.equal(fake.typed.get('/sign-in|Password'), password);
  const firstExplore = r.trace.findIndex((t) => t.source !== 'bootstrap');
  const boot = r.trace.slice(0, firstExplore < 0 ? r.trace.length : firstExplore);
  assert.ok(boot.length >= 3 && boot.every((t) => t.source === 'bootstrap'), 'the bootstrap steps come first');
  assert.ok(boot.some((t) => t.action.startsWith('type') && /Email/i.test(t.action)) && boot.some((t) => t.action.startsWith('tap') && /Sign in/.test(t.action)), boot.map((t) => t.action).join(' | '));
  assert.ok(!JSON.stringify(r.trace).includes(password), 'the password never reaches the trace');
  assert.equal(r.trace[firstExplore]?.from, '/home', 'exploration starts after sign-in, on /home');
  assert.ok(r.tapRoutes.includes('/feed') || r.tapRoutes.includes('/me'), `explored past sign-in: ${r.tapRoutes.join(' ')}`);
  assert.ok(!r.trace.some((t) => /Log out/i.test(t.action)), 'the deny list keeps Log out off');
  await driver.close();
});

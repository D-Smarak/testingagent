import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type {DriverActResult, DriverObservation, ExploreDriver} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import type {ExploreAction, ExploreStepAction} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {humanInputFor} from '../../packages/worker/src/engines/flutter/explore-human.ts';
import {
  catalogueSummary, compileSteps, REALISM_CASES, realismCase, realismCasesFor, realismLevel, casesForLevel, redactEvidence, runRealismCase,
  type ApiOp, type RealismDevice, type RealismEnv, type RealismObservation,
} from '../../packages/worker/src/engines/flutter/realism/index.ts';
import {BridgeLifecycle, parseLifecycleResult, LIFECYCLE_EXTENSION} from '../../packages/worker/src/engines/flutter/bridge-lifecycle.ts';

// ---------------------------------------------------------------------------------------------------------------
// A small fake app behind the ExploreDriver seam, with switchable planted defects.
// ---------------------------------------------------------------------------------------------------------------

type Bug = 'clearOnResume' | 'noDebounce' | 'spinnerAfterPause' | 'relaunchSignsOut' | 'deepLinkBypass' | 'fieldUnderKeyboard' | 'backMismatch'
  | 'silentServerError' | 'clipLargeText' | 'imeDoesNothing' | 'technicalTextOffline';

const SCREEN = {width: 1080, height: 2340};
const op = (method: string, pathShape: string, status: number): ApiOp => ({method, pathShape, status, ms: 40});

class FakeApp implements ExploreDriver {
  readonly kind = 'fake' as const;
  readonly deviceId = 'fake-1';
  route = '/form';
  stack: string[] = ['/home'];
  signedIn = true;
  values: Record<string, string> = {};
  focused: string | null = null;
  lifecycleState: 'resumed' | 'inactive' | 'paused' = 'resumed';
  spinner = 0;
  textScale = 1;
  dark = false;
  message: string | null = null;
  network: 'normal' | 'slow' | 'offline' = 'normal';
  failNext = 0;
  expired = false;
  pendingLink: string | null = null;
  inflight = false;
  pendingOps: ApiOp[] = [];
  clock = 0;
  calls: string[] = [];
  constructor(readonly bugs: ReadonlySet<Bug> = new Set()) {}

  private control(name: string, kind: ExploreAction['kind'], row: number, extra: Partial<ExploreAction> = {}): ExploreAction {
    const top = this.bugs.has('fieldUnderKeyboard') && kind === 'textField' ? 1700 + row * 150 : 300 + row * 170;
    const box = {left: 80, top, right: 1000, bottom: top + 140};
    return {id: `${this.route}#${name}`, controlKey: `${this.route}#${name}`, kind, label: name, hint: '', identifier: '', obscured: false, focused: this.focused === `${this.route}#${name}`, enabled: true,
      box, center: [540, top + 70], ...(kind === 'textField' ? {value: this.values[`${this.route}#${name}`] ?? ''} : {}), ...extra};
  }
  private actions(): ExploreAction[] {
    switch (this.route) {
      case '/home': return [this.control('Open form', 'button', 0), this.control('Open list', 'button', 1), this.control('Settings', 'button', 2)];
      case '/form': return [this.control('Title', 'textField', 0), this.control('Body', 'textField', 1), this.control('Submit', 'button', 2), this.control('Back', 'button', 3)];
      case '/login': return [this.control('Email', 'textField', 0), this.control('Password', 'textField', 1, {obscured: true, value: undefined}), this.control('Sign in', 'button', 2)];
      default: return [this.control('Back', 'button', 0), this.control('Item one', 'tap', 1), this.control('Item two', 'tap', 2)];
    }
  }
  async observe(): Promise<DriverObservation & RealismObservation> {
    this.calls.push('observe');
    const labels = [...this.actions().map((a) => a.label), ...(this.message ? [this.message] : []), `screen ${this.route}`];
    return {route: this.route, stateId: `${this.route}|${this.message ?? ''}`, actions: this.actions(), labels, foreground: true,
      keyboardShown: this.focused !== null, ...(this.focused ? {imeTopPx: 1400} : {}),
      uiHealth: {spinners: this.spinner, clippedText: this.bugs.has('clipLargeText') && this.textScale > 1.3 ? 2 : 0, errorScreen: false,
        rawErrorText: this.bugs.has('technicalTextOffline') && this.network === 'offline' ? ['SocketException: Failed host lookup'] : []},
      screen: SCREEN, atMs: this.clock};
  }
  private go(route: string) { this.stack.push(this.route); this.route = route; this.focused = null; this.message = null; }
  private signInAttempt() {
    const email = this.values['/login#Email'] ?? '';
    if (email.trim() === 'synthetic.user@example.test') { this.signedIn = true; this.go('/home'); } else this.message = 'Invalid email';
  }
  private submit(): ApiOp[] {
    if (this.inflight && !this.bugs.has('noDebounce')) return [];
    this.inflight = true;
    if (this.network === 'offline') { this.message = 'No connection, try again'; return [op('POST', '/api/posts', 0)]; }
    if (this.failNext > 0) { this.failNext--; this.message = this.bugs.has('silentServerError') ? null : 'Could not save, try again'; return [op('POST', '/api/posts', 500)]; }
    const title = this.values['/form#Title'] ?? '';
    if (title.trim().length < 2) { this.message = 'Title is required'; return []; }
    return [op('POST', '/api/posts', 201)];
  }
  async act(step: ExploreStepAction, target?: ExploreAction): Promise<DriverActResult> {
    this.calls.push(`act:${step.kind}`);
    let apiOps: ApiOp[] = [];
    if (step.kind === 'tap' || step.kind === 'type') {
      // Like a real screen: the tap hits whatever control is under the point now (stale targets may hit another one).
      const [x, y] = step.center;
      const a = this.actions().find((c) => x >= c.box.left && x <= c.box.right && y >= c.box.top && y <= c.box.bottom);
      void target;
      if (!a) return {performed: true, elapsedMs: 5};
      if (a.kind === 'textField') {
        this.focused = a.controlKey;
        if (step.kind === 'type') this.values[a.controlKey] = (this.values[a.controlKey] ?? '') + step.text;
      } else if (a.label === 'Submit') apiOps = this.submit();
      else if (a.label === 'Sign in') this.signInAttempt(); else if (a.label === 'Back') this.route = this.stack.pop() ?? '/home';
      else if (a.label === 'Open form') this.go('/form');
      else if (a.label === 'Open list') { this.go('/list'); apiOps = [op('GET', '/api/feed', 200)]; }
      else if (a.label === 'Settings') this.go('/settings');
      else this.go(`${this.route}/item`);
    } else if (step.kind === 'back') {
      this.focused = null;
      this.message = null;
      this.route = this.bugs.has('backMismatch') ? '/settings' : this.stack.pop() ?? '/home';
    } else if (step.kind === 'pull-to-refresh') {
      if (this.expired) { this.signedIn = false; this.go('/login'); this.message = 'Session expired, sign in again'; }
      else apiOps = [op('GET', '/api/feed', this.network === 'offline' ? 0 : 200)];
    } else if (step.kind === 'ime-submit') {
      if (!this.bugs.has('imeDoesNothing') && this.route === '/form') apiOps = this.submit();
      if (this.route === '/login') this.signInAttempt();
    } else if (step.kind === 'open-link') {
      if (this.signedIn || this.bugs.has('deepLinkBypass')) this.go('/item/7'); else { this.pendingLink = '/item/7'; this.go('/login'); }
    }
    return {performed: true, inputVia: 'sim', apiOps, elapsedMs: 30};
  }
  async screenshot() { return {ok: false}; }
  /** Like go_router's `go`: the stack is rebuilt from the route, not pushed. */
  async navigate(route: string) { this.calls.push('navigate'); this.route = route; for (const k of Object.keys(this.values)) if (k.startsWith(route + '#')) delete this.values[k]; this.stack = ['/home']; this.focused = null; this.message = null; this.inflight = false; return {navigated: true, route}; }
  async relaunch() {
    this.calls.push('relaunch');
    this.values = {}; this.focused = null; this.stack = []; this.inflight = false;
    if (this.bugs.has('relaunchSignsOut')) { this.signedIn = false; this.route = '/login'; } else this.route = this.signedIn ? '/home' : '/login';
  }
  async lifecycle(event: 'pause' | 'resume' | 'inactive' | 'detach') {
    this.calls.push(`lifecycle:${event}`);
    if (event === 'detach') return false;
    if (event === 'resume') {
      if (this.lifecycleState === 'paused') {
        if (this.bugs.has('clearOnResume')) this.values = {};
        if (this.bugs.has('spinnerAfterPause')) this.spinner = 1;
        this.pendingOps.push(op('GET', '/api/feed', 200));
      }
      this.lifecycleState = 'resumed';
    } else this.lifecycleState = event === 'pause' ? 'paused' : this.lifecycleState === 'paused' ? 'paused' : 'inactive';
    return true;
  }
  async close() {}
}

function envFor(app: FakeApp, over: Partial<RealismEnv> = {}): RealismEnv {
  const device: RealismDevice = {physical: false, platform: 'gym', lane: 'gym'};
  return {
    device, driver: app,
    sleep: async (ms) => { app.clock += ms; app.inflight = app.inflight && ms < 300; },
    drainApiOps: () => app.pendingOps.splice(0),
    network: {
      setProfile: async (p) => { app.network = p; app.calls.push(`net:${p}`); return true; },
      failNext: async (_m, _s, n = 1) => { app.failNext = n; return true; },
      expireSession: async () => { app.expired = true; return true; },
      reset: async () => { app.network = 'normal'; app.failNext = 0; app.calls.push('net:reset'); },
    },
    display: {setDisplay: async (o) => { if ('textScale' in o) app.textScale = o.textScale ?? 1; if ('brightness' in o) app.dark = o.brightness === 'dark'; return true; }},
    session: {
      signOut: async () => { app.signedIn = false; app.route = '/login'; return true; },
      signIn: async () => { app.signedIn = true; app.expired = false; app.message = null; app.route = app.pendingLink ?? app.stack.filter((r) => r !== '/login').at(-1) ?? '/home'; app.pendingLink = null; return true; },
    },
    keyboard: {backspace: async (n) => { if (app.focused) app.values[app.focused] = [...(app.values[app.focused] ?? '')].slice(0, -n || undefined).join(''); return true; }},
    peer: new FakeApp(),
    inputs: {signIn: {identifier: 'synthetic.user@example.test', secret: 'synthetic-secret'}, deepLink: {url: 'nepolive-test://item/7', route: '/item/7'}},
    ...over,
  };
}

const startOn = (route: string, bugs: Bug[] = [], signedIn = true) => {
  const app = new FakeApp(new Set(bugs));
  app.route = route;
  app.signedIn = signedIn;
  return app;
};

// ---------------------------------------------------------------------------------------------------------------

const APPENDIX_C: [number, string, string][] = [
  [1, 'Background and resume in the middle of a form', 'A'], [2, 'Background while a request is pending', 'A'], [3, 'Kill and relaunch the app', 'B'],
  [4, 'Rotate or resize mid-flow', 'A,C'], [5, 'Keyboard opens over the focused field', 'A'], [6, 'Short interruption, inactive then active', 'A'],
  [7, 'Double tap on a submit button', 'A'], [8, 'Rage taps on a slow control', 'A'], [9, 'Back while loading', 'A'], [10, 'Tap during a page transition', 'A'],
  [11, 'Fast fling to the end and back', 'A'], [12, 'Leave a flow half way and return', 'A'], [13, 'Typos with corrections', 'A'],
  [14, 'Paste long text, emoji, Devanagari, Nepali numerals', 'A'], [15, 'Leading and trailing spaces in sign-in fields', 'A'], [16, 'Instant fill and immediate submit', 'A'],
  [17, 'Keyboard action key instead of the button', 'A'], [18, 'Slow network, then normal', 'D'], [19, 'Offline in the middle of an action, then online', 'D'],
  [20, 'Server error on a change request', 'D'], [21, 'Large text with dark mode', 'A'], [22, 'Small screen with large text', 'A'], [23, 'Deep link while signed out', 'A'],
  [24, 'System back against in-app back', 'A'], [25, 'Session expires mid-use', 'D'], [26, 'Same account on two devices', 'A'], [27, 'Permission denied, later granted', 'B'],
  [28, 'Long idle, then resume', 'A'],
];

test('X6.3 catalogue: all 28 Appendix C cases as data, with classes and invariants; ≥ 24 implemented (bar H2 count)', () => {
  assert.equal(REALISM_CASES.length, 28);
  for (const [n, name, classes] of APPENDIX_C) {
    const c = realismCase(String(n))!;
    assert.equal(c.id, `RC${String(n).padStart(2, '0')}`);
    assert.equal(c.name, name);
    assert.equal(c.classes.join(','), classes, `${c.id} class`);
    assert.ok(c.mustStayTrue.length > 5);
    assert.equal(typeof c.check, 'function');
    assert.ok(Object.isFrozen(c));
    if (c.status !== 'implemented') assert.ok(c.blockedBy && c.blockedBy.length > 20, `${c.id} says what blocks it`);
  }
  const s = catalogueSummary();
  assert.deepEqual({total: s.total, implemented: s.implemented, partial: s.partial, blocked: s.blocked}, {total: 28, implemented: 26, partial: 1, blocked: 1});
  assert.ok(s.implemented >= 24);
  assert.equal(realismCase('RC04')!.status, 'partial');
  assert.equal(realismCase('RC27')!.status, 'blocked');
});

test('X6.3 gate: class C refused on physical devices, class D refused off synthetic lanes, every case refused on non-synthetic lanes', () => {
  const phone = realismCasesFor({physical: true, platform: 'android', lane: 'local'});
  assert.deepEqual(phone.refused.map((r) => r.id).sort(), ['RC04', 'RC27']);
  assert.equal(phone.lifecycleMode, 'in-app-signal');
  assert.match(phone.refused.find((r) => r.id === 'RC04')!.reason, /emulator\/simulator/);
  for (const lane of ['staging-live', 'production', 'dev', '']) {
    const sel = realismCasesFor({physical: false, platform: 'android', lane});
    assert.equal(sel.allowed.length, 0, `${lane}: nothing allowed`);
    for (const id of ['RC18', 'RC19', 'RC20', 'RC25']) assert.match(sel.refused.find((r) => r.id === id)!.reason, /not synthetic/);
  }
  const emu = realismCasesFor({physical: false, platform: 'android', lane: 'qa-clone'}, {osControl: true});
  assert.ok(emu.allowed.some((c) => c.id === 'RC04'));
  assert.equal(emu.lifecycleMode, 'os-press');
  const ios = realismCasesFor({physical: false, platform: 'ios', lane: 'local'});
  assert.match(ios.refused.find((r) => r.id === 'RC24')!.reason, /iOS has no system back/);
  for (const c of realismCasesFor({physical: true, platform: 'android', lane: 'local'}).allowed) assert.ok(!c.usesClasses.includes('C'));
});

test('X6.3 OD-12: no case ever emits a real Home or app-switch press on a physical phone', async () => {
  const samples: RealismObservation[] = [];
  for (const route of ['/home', '/form', '/login', '/list']) samples.push(await startOn(route, [], route !== '/login').observe());
  {
    const phone: RealismDevice = {physical: true, platform: 'android', lane: 'local'};
    const env = envFor(new FakeApp());
    let compiled = 0;
    for (const c of realismCasesFor(phone).allowed) {
      for (const obs of samples) {
        if (!c.applies(obs, env)) continue;
        // Even when the host offers an OsControl, a physical device compiles to the in-app signal.
        const steps = compileSteps(c.script(obs, env), phone, {osControl: true});
        compiled++;
        assert.ok(!steps.some((s) => s.op === 'os'), `${c.id} on ${obs.route}`);
        assert.ok(!steps.some((s) => s.op === 'background' || s.op === 'interrupt'), 'abstract steps are compiled away');
      }
    }
    assert.ok(compiled >= 30, `compiled ${compiled} case/screen pairs`);
    const bg = compileSteps([{op: 'background', holdMs: 1000}], phone, {osControl: true});
    assert.deepEqual(bg.map((s) => s.op === 'lifecycle' ? s.event : s.op), ['inactive', 'pause', 'wait', 'resume']);
    const emu = compileSteps([{op: 'background', holdMs: 1000}, {op: 'interrupt', holdMs: 500}], {physical: false, platform: 'android', lane: 'local'}, {osControl: true});
    assert.deepEqual(emu.map((s) => s.op === 'os' ? s.call : s.op), ['home', 'wait', 'front', 'app-switch', 'wait', 'front']);
    assert.throws(() => compileSteps([{op: 'os', call: 'home'}], phone), /refused on a physical device/);
  }
});

test('X6.3 runner refuses a class C case on a physical phone and never calls the OS control', async () => {
  const app = new FakeApp();
  const osCalls: string[] = [];
  const os = {pressHome: async () => { osCalls.push('home'); return true; }, appSwitch: async () => { osCalls.push('switch'); return true; },
    bringToFront: async () => { osCalls.push('front'); return true; }, rotate: async () => { osCalls.push('rotate'); return true; }};
  const phone: RealismDevice = {physical: true, platform: 'android', lane: 'local'};
  for (const c of REALISM_CASES) {
    const r = await runRealismCase(c, envFor(startOn('/form'), {device: phone, os}));
    assert.notEqual(r.status, 'error', `${c.id}: ${r.details.join('; ')}`);
  }
  assert.deepEqual(osCalls, []);
  assert.equal((await runRealismCase(realismCase('RC04')!, envFor(app, {device: phone, os}))).status, 'refused');
  // On an emulator the same case rotates through the OS control.
  const emu = await runRealismCase(realismCase('RC04')!, envFor(startOn('/form'), {os}));
  assert.equal(emu.status, 'passed');
  assert.deepEqual(osCalls, ['rotate', 'rotate']);
});

test('X6.3 clean fake app: every runnable case passes or is inconclusive, none fails (H3 shape on Tier S)', async () => {
  const counts: Record<string, number> = {};
  for (const route of ['/form', '/home', '/login', '/list']) {
    for (const c of REALISM_CASES) {
      const r = await runRealismCase(c, envFor(startOn(route, [], route !== '/login')));
      counts[r.status] = (counts[r.status] ?? 0) + 1;
      assert.ok(r.status !== 'failed' && r.status !== 'error', `${c.id} on ${route}: ${r.status} ${r.details.join('; ')}`);
    }
  }
  assert.ok((counts.passed ?? 0) >= 40, JSON.stringify(counts));
  if (process.env.TA_PRINT_REALISM) console.log('clean-app statuses', JSON.stringify(counts));
});

test('X6.3 planted defects are found with their case on (and the clean app passes the same case)', async () => {
  const plants: [Bug, string, string][] = [
    ['clearOnResume', 'RC01', '/form'], ['spinnerAfterPause', 'RC02', '/form'], ['relaunchSignsOut', 'RC03', '/home'], ['fieldUnderKeyboard', 'RC05', '/form'],
    ['spinnerAfterPause', 'RC28', '/home'], ['noDebounce', 'RC07', '/form'], ['noDebounce', 'RC08', '/form'], ['imeDoesNothing', 'RC17', '/form'],
    ['technicalTextOffline', 'RC19', '/form'], ['silentServerError', 'RC20', '/form'], ['clipLargeText', 'RC21', '/home'], ['deepLinkBypass', 'RC23', '/home'],
    ['backMismatch', 'RC24', '/form'],
  ];
  // A valid title so submits reach the backend; RC17 compares two phases and needs the form to start the same both times.
  const fill = async (app: FakeApp, route: string, id: string) => { if (route === '/form' && id !== 'RC17') app.values['/form#Title'] = 'hello'; };
  for (const [bug, id, route] of plants) {
    const clean = startOn(route); await fill(clean, route, id);
    const buggy = startOn(route, [bug]); await fill(buggy, route, id);
    const ok = await runRealismCase(realismCase(id)!, envFor(clean));
    const bad = await runRealismCase(realismCase(id)!, envFor(buggy));
    assert.equal(ok.status, 'passed', `${id} clean: ${ok.details.join('; ')} ${JSON.stringify(ok.evidence?.apiOpsAfter)}`);
    assert.equal(bad.status, 'failed', `${id} with ${bug}: ${bad.status} ${bad.details.join('; ')}`);
    assert.ok(bad.details.length > 0);
  }
});

test('X6.3 runner: capabilities are checked, the environment is always restored, evidence redacts typed values', async () => {
  const app = startOn('/form');
  const r = await runRealismCase(realismCase('RC18')!, envFor(app, {network: undefined}));
  assert.equal(r.status, 'skipped');
  assert.deepEqual(r.missing, ['network']);
  const noLife = new FakeApp();
  (noLife as {lifecycle?: unknown}).lifecycle = undefined;
  assert.equal((await runRealismCase(realismCase('RC01')!, envFor(noLife))).status, 'skipped');

  // Network shaping is reset even when a step throws; a paused app is resumed.
  const app2 = startOn('/form');
  let n = 0;
  const throwing = envFor(app2);
  const realSleep = throwing.sleep!;
  throwing.sleep = async (ms, s) => { if (++n === 2) throw new Error('boom'); return realSleep(ms, s); };
  const r2 = await runRealismCase(realismCase('RC28')!, throwing);
  assert.equal(r2.status, 'error');
  assert.equal(app2.lifecycleState, 'resumed');
  const app3 = startOn('/form');
  const env3 = envFor(app3);
  env3.sleep = async (ms) => { app3.clock += ms; if (app3.network === 'slow' && ms >= 800) throw new Error('boom'); };
  assert.equal((await runRealismCase(realismCase('RC18')!, env3)).status, 'error');
  assert.equal(app3.network, 'normal');
  assert.ok(app3.calls.includes('net:reset'));

  // Typed values never leave through the redacted evidence; secrets are never stored as intended values.
  const r4 = await runRealismCase(realismCase('RC15')!, envFor(startOn('/login', [], false)));
  assert.equal(r4.status, 'passed');
  assert.deepEqual(r4.evidence!.intended, {'@deepLinkRoute': '/item/7'});
  const r5 = await runRealismCase(realismCase('RC01')!, envFor(startOn('/form')));
  const text = JSON.stringify(redactEvidence(r5.evidence!));
  assert.ok(!text.includes('ta realism one'));
  assert.ok(text.includes('chars]'));
});

test('X6.3 human model drives realism taps and typos through the seam (RC13 with corrections)', async () => {
  const app = startOn('/form');
  const human = humanInputFor('fake', 'human', 'hurried', 4);
  const r = await runRealismCase(realismCase('RC13')!, envFor(app, {human}));
  assert.equal(r.status, 'passed', r.details.join('; '));
  assert.ok((r.calls.act ?? 0) >= 'tarealism thirteen'.length);
  assert.ok((r.calls.keyboard ?? 0) >= 1);
});

test('X6.5 realism levels RL1–RL5', () => {
  assert.equal(realismLevel({human: {mode: 'fast'}}).level, 'RL1');
  assert.equal(realismLevel({human: {mode: 'fast'}, cases: casesForLevel('RL4')}).level, 'RL1', 'cases without the motor model stay RL1');
  const rl2 = realismLevel({human: {mode: 'human', persona: 'elderly'}});
  assert.equal(rl2.level, 'RL2');
  assert.deepEqual(rl2.next?.level, 'RL3');
  assert.ok(rl2.next!.needs.some((n) => /interruption/.test(n)));
  assert.equal(realismLevel({human: {mode: 'human', persona: 'robot'}}).level, 'RL1');
  assert.equal(realismLevel({human: {mode: 'human'}, cases: ['RC01', 'RC02', 'RC06', 'RC12', 'RC07', 'RC08']}).level, 'RL3');
  assert.equal(realismLevel({human: {mode: 'human'}, cases: ['RC01', 'RC02', 'RC06', 'RC07', 'RC08']}).level, 'RL2', '3 interruption cases are not enough');
  const rl4cases = casesForLevel('RL4');
  const rl4 = realismLevel({human: {mode: 'human'}, cases: rl4cases});
  assert.equal(rl4.level, 'RL4');
  assert.ok(rl4.casesOn['two-device'].includes('RC26'));
  assert.equal(realismLevel({human: {mode: 'human'}, cases: rl4cases, calibration: {recordings: 3, agreeing: 4, compared: 6}}).level, 'RL4');
  const rl5 = realismLevel({human: {mode: 'human'}, cases: rl4cases, calibration: {recordings: 3, agreeing: 5, compared: 6}});
  assert.equal(rl5.level, 'RL5');
  assert.equal(rl5.next, undefined);
  assert.ok(rl5.features.calibrated && rl5.features.motorModel);
  // Blocked and unknown cases never count; the device gate applies.
  const withBlocked = realismLevel({human: {mode: 'human'}, cases: ['RC27', 'RC99']});
  assert.deepEqual(withBlocked.ignored.map((i) => i.id), ['RC27', 'RC99']);
  const phone: RealismDevice = {physical: true, platform: 'android', lane: 'local'};
  const onPhone = realismLevel({human: {mode: 'human'}, cases: ['RC04', ...rl4cases]}, phone);
  assert.ok(onPhone.ignored.some((i) => i.id === 'RC04'));
  assert.equal(realismLevel({human: {mode: 'human'}, cases: casesForLevel('RL4', phone)}, phone).level, 'RL4', 'RL4 is reachable on a physical phone on a synthetic lane');
  assert.equal(realismLevel({human: {mode: 'human'}, cases: rl4cases}, {physical: true, platform: 'android', lane: 'staging-live'}).level, 'RL2');
});

test('X6.3 bridge lifecycle client: defensive parsing, detach refused, state must match, Dart extension registered', async () => {
  const sent: Record<string, string>[] = [];
  let reply: unknown = {ok: true, state: 'paused', transitions: ['inactive', 'hidden', 'paused'], route: '/home'};
  const lc = new BridgeLifecycle({hasExtension: (n) => n === 'lifecycle', call: async (p) => { sent.push(p); return reply; }});
  assert.ok(lc.available);
  assert.deepEqual(await lc.signal('pause'), {ok: true, state: 'paused', transitions: ['inactive', 'hidden', 'paused'], route: '/home'});
  assert.deepEqual(sent, [{state: 'pause'}]);
  reply = {ok: true, state: 'inactive', transitions: []};
  assert.equal((await lc.signal('pause')).ok, false, 'ending in another state is not done');
  assert.equal((await lc.signal('detach')).ok, false);
  assert.equal(sent.length, 2, 'detach is never sent');
  const hook = lc.driverHook();
  reply = {ok: true, state: 'resumed', transitions: ['resumed']};
  assert.equal(await hook('resume'), true);
  assert.equal(await hook('detach'), false);
  const old = new BridgeLifecycle({hasExtension: () => false, call: async () => { throw new Error('must not be called'); }});
  assert.equal((await old.signal('resume')).reason, 'build has no lifecycle extension');
  assert.deepEqual(parseLifecycleResult({ok: 'yes', state: 'weird', transitions: ['paused', 3, 'x'], route: 5}), {ok: false, state: null, transitions: ['paused'], route: null});
  assert.equal(LIFECYCLE_EXTENSION, 'ext.testingagent.lifecycle');
  const dart = fs.readFileSync(new URL('../../targets/nepolive/flutter/testingagent_bridge.dart', import.meta.url), 'utf8');
  assert.match(dart, /developer\.registerExtension\('ext\.testingagent\.lifecycle'/);
  assert.match(dart, /handleAppLifecycleStateChanged\(ladder\[i\]\)/);
  assert.ok(!/AppLifecycleState\.detached/.test(dart), 'the bridge never sends detached');
});

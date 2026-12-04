import {setTimeout as delay} from 'node:timers/promises';
import {isLoopbackHost, type MobileBootstrapStep, type ScenarioRole} from '../../../../contracts/src/index.ts';
import {DeviceBroker} from '../../android/broker.ts';
import {jobPackage} from '../../android/policy.ts';
import {BridgeLifecycle, lifecycleTransportFor} from '../flutter/bridge-lifecycle.ts';
import type {DriverActContext, DriverActResult, DriverObservation, DriverScreenshot, ExploreDriver, SavedScreenshot} from '../flutter/explore-driver.ts';
import {AndroidExploreDriver, type AndroidDriverOptions} from '../flutter/explore-driver-android.ts';
import type {ExploreAction, ExploreStepAction} from '../flutter/explore-graph.ts';
import {flutterTarget} from '../flutter/matrix.ts';
import {registerScenarioDriver, type ScenarioDriverContext} from './index.ts';

/**
 * W10 X8 — the Android adapter for `mobile-scenario` (same-worker mode). One adapter per leased device: a
 * `DeviceBroker` scoped to that serial and to the job's package, wrapped in the real `AndroidExploreDriver` (the X0.3
 * seam), so every adb command a scenario issues goes through the same fail-closed allowlist as exploration.
 *
 * Package and grant. A scenario role names no package: the job carries one package (`job.packageName`, resolved by
 * the coordinator), and the coordinator checks the per-device grant for that package on every device of the job, at
 * creation (`services/job-create.ts`) and again at lease time (`routes/workers.ts`). Here the package is re-checked
 * against the exact allowlist (`jobPackage`) and the broker refuses every command for any other package. The broker
 * also carries the job's lease guard, so a lost lease stops every device side effect.
 *
 * Device setup, per role: reverse-map the loopback origin port (never rebinding another mapping), optionally clear
 * the app's own data (only when the job asks and the environment allows it; checked by the engine), launch, sign the
 * role's synthetic account in through the target's declarative `authSteps` (credentials stay in memory, typed as
 * secrets, never logged), and expose the bridge's in-app lifecycle signal (OD-12: no Home or app-switch press on a
 * phone). iOS roles have no adapter on this worker: they run cross-worker through the companion's session job.
 */

const DEFAULT_DENY = 'delete|remove|logout|sign out|log out|deactivate|permanently|uninstall|pay now|sign in with apple|sign in with google|sign in with facebook';
const DEFAULT_AUTH_PREFIXES = ['/splash', '/onboarding', '/welcome', '/sign-in', '/sign-up', '/login', '/forgot-password'];

/** What the adapter needs from a device driver (the real `AndroidExploreDriver`, or a fake in unit tests). */
export type AndroidScenarioDevice = Pick<AndroidExploreDriver, 'deviceId' | 'observe' | 'act' | 'screenshot' | 'saveScreenshot' | 'navigate' | 'relaunch' |
  'ready' | 'reverseList' | 'reverseAdd' | 'reverseRemove' | 'clearPackage' | 'launchAndWait' | 'ensureBridge' | 'close' | 'readDisplay'> & {uiHealth?: AndroidExploreDriver['uiHealth']};

export type AndroidScenarioDeps = {
  /** Test seam: build the device driver (default: `new AndroidExploreDriver(new DeviceBroker(serial, pkg, guard, signal), …)`). */
  device?: (serial: string, pkg: string, opts: AndroidDriverOptions, ctx: ScenarioDriverContext, signal?: AbortSignal) => AndroidScenarioDevice;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

type Creds = {email?: string; password?: string; phone?: string};

const norm = (s: string | undefined) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/** Loopback origin port to reverse-map onto the phone (`null`: nothing to map, e.g. a non-loopback synthetic lane). */
export function originReversePort(origin: unknown): number | null {
  if (typeof origin !== 'string') return null;
  try {
    const url = new URL(origin);
    if (!isLoopbackHost(url.hostname) || !['http:', 'https:'].includes(url.protocol)) return null;
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

/** `{{email}}` / `{{password}}` / `{{phone}}` from the role's synthetic account; null when one is missing. */
export function resolveAuthText(raw: string, creds: Creds): {text: string; secret: boolean} | null {
  let missing = false;
  const text = raw.replace(/\{\{(email|password|phone)\}\}/g, (_m, k: keyof Creds) => {
    const v = creds[k];
    if (typeof v !== 'string' || !v) { missing = true; return ''; }
    return v;
  });
  return missing ? null : {text, secret: /\{\{password\}\}/.test(raw)};
}

const findTap = (actions: ExploreAction[], text: string) => {
  const t = norm(text);
  const pool = actions.filter(a => a.enabled && a.kind !== 'textField');
  return pool.find(a => norm(a.label) === t) ?? pool.find(a => norm(a.label).includes(t));
};
const findField = (actions: ExploreAction[], field?: string) => {
  const pool = actions.filter(a => a.enabled && a.kind === 'textField');
  return field ? pool.find(a => `${norm(a.label)} ${norm(a.hint)} ${norm(a.identifier)}`.includes(norm(field))) : pool.find(a => a.focused) ?? pool[0];
};

/**
 * Run a target's declarative sign-in steps through an `ExploreDriver` (no adb of its own, no model call). Returns
 * true when the app ends on a screen outside the auth routes.
 */
export async function runAuthSteps(driver: Pick<ExploreDriver, 'observe' | 'act'>, steps: readonly MobileBootstrapStep[], creds: Creds,
  opts: {authPrefixes?: readonly string[]; signal?: AbortSignal; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>} = {}): Promise<{ok: boolean; reason?: string}> {
  const sleep = opts.sleep ?? ((ms: number, signal?: AbortSignal) => delay(ms, undefined, {signal}));
  const prefixes = opts.authPrefixes?.length ? opts.authPrefixes : DEFAULT_AUTH_PREFIXES;
  const onAuth = (route: string | null) => !route || prefixes.some(p => route.startsWith(p));
  for (const [i, step] of steps.entries()) {
    opts.signal?.throwIfAborted();
    switch (step.kind) {
      case 'waitRoute': {
        const end = Date.now() + step.timeoutMs;
        let seen: string | null = null;
        for (;;) {
          seen = (await driver.observe(opts.signal)).route;
          if (seen && seen.startsWith(step.route)) break;
          if (Date.now() >= end) return {ok: false, reason: `auth step ${i}: route ${step.route} not reached (on ${seen ?? 'unknown'})`};
          await sleep(500, opts.signal);
        }
        break;
      }
      case 'type': {
        const o = await driver.observe(opts.signal);
        const field = findField(o.actions, step.field);
        if (!field) return {ok: false, reason: `auth step ${i}: no field ${step.field ?? '(first)'}`};
        const resolved = resolveAuthText(step.text, creds);
        if (!resolved) return {ok: false, reason: `auth step ${i}: the role's synthetic account has no value for ${step.text.replace(/[^{}a-z]/g, '')}`};
        const r = await driver.act({kind: 'type', actionId: field.id, label: field.label, center: field.center, text: resolved.text, ...(resolved.secret ? {isSecret: true, redactedText: '***'} : {}), selector: field.selector}, field, opts.signal);
        if (!r.performed) return {ok: false, reason: `auth step ${i}: typing refused (${r.reason ?? 'no reason'})`};
        await sleep(step.waitMs, opts.signal);
        break;
      }
      case 'tap': {
        const o = await driver.observe(opts.signal);
        const a = findTap(o.actions, step.text);
        if (!a) {
          if (step.optional) continue;
          return {ok: false, reason: `auth step ${i}: no control labelled "${step.text}"`};
        }
        const r = await driver.act({kind: 'tap', actionId: a.id, label: a.label, center: a.center, selector: a.selector}, a, opts.signal);
        if (!r.performed && !step.optional) return {ok: false, reason: `auth step ${i}: tap refused (${r.reason ?? 'no reason'})`};
        await sleep(step.waitMs, opts.signal);
        break;
      }
      case 'hideKeyboard': await driver.act({kind: 'hide-keyboard'}, undefined, opts.signal); await sleep(step.waitMs, opts.signal); break;
      case 'pressBack': await driver.act({kind: 'back'}, undefined, opts.signal); await sleep(step.waitMs, opts.signal); break;
      case 'scroll': await driver.act({kind: 'scroll', direction: step.direction}, undefined, opts.signal); await sleep(step.waitMs, opts.signal); break;
    }
  }
  const route = (await driver.observe(opts.signal)).route;
  return onAuth(route) ? {ok: false, reason: `still on ${route ?? 'an unknown route'} after sign-in`} : {ok: true};
}

/** The scenario-facing driver for one Android role: the device driver plus the in-app lifecycle signal. */
export class AndroidScenarioDriver implements ExploreDriver {
  readonly kind = 'android' as const;
  readonly deviceId: string;
  constructor(private readonly device: AndroidScenarioDevice, private readonly cleanup: () => Promise<void>) {
    this.deviceId = device.deviceId;
  }
  observe(signal?: AbortSignal): Promise<DriverObservation> { return this.device.observe(signal); }
  act(step: ExploreStepAction, target: ExploreAction | undefined, signal?: AbortSignal, ctx?: DriverActContext): Promise<DriverActResult> { return this.device.act(step, target, signal, ctx); }
  screenshot(): Promise<DriverScreenshot> { return this.device.screenshot(); }
  saveScreenshot(dir: string, name: string, signal?: AbortSignal): Promise<SavedScreenshot | undefined> { return this.device.saveScreenshot(dir, name, signal); }
  navigate(route: string): Promise<{navigated: boolean; route: string | null; error?: string}> { return this.device.navigate(route); }
  relaunch(): Promise<void> { return this.device.relaunch(); }
  /** OD-12: the bridge's in-app lifecycle signal only (never a Home or app-switch key); `detach` is not sent in-app. */
  async lifecycle(event: 'pause' | 'resume' | 'inactive' | 'detach'): Promise<boolean> {
    if (event === 'detach') return false;
    const bridge = await this.device.ensureBridge(6000);
    if (!bridge) return false;
    const lc = new BridgeLifecycle(lifecycleTransportFor(bridge));
    return lc.available ? (await lc.signal(event)).ok : false;
  }
  close(): Promise<void> { return this.cleanup(); }
}

/**
 * Prepare one Android role on one leased device and return its scenario driver. Throws (with a named reason) when the
 * package is not allowlisted, the loopback port is taken by another mapping, the app does not start, or sign-in fails.
 */
export async function createAndroidScenarioDriver(binding: {role: ScenarioRole; deviceId: string}, job: any, signal: AbortSignal | undefined,
  ctx: ScenarioDriverContext = {}, deps: AndroidScenarioDeps = {}): Promise<AndroidScenarioDriver> {
  if (binding.role.platform !== 'android') throw Error(`Role ${binding.role.id} is not an Android role`);
  const pkg = jobPackage(job);
  let target: ReturnType<typeof flutterTarget> | undefined;
  try { target = flutterTarget(job); } catch { target = undefined; }
  const cfg = target?.explorer;
  const opts: AndroidDriverOptions = {
    pkg, observeMode: 'batched', isEmulator: binding.deviceId.startsWith('emulator-'), denyRegex: new RegExp(cfg?.denyActionPattern ?? DEFAULT_DENY, 'i'),
    deepLinks: target?.deepLinks ?? {schemes: [], hosts: []}, signal,
  };
  const device = deps.device ? deps.device(binding.deviceId, pkg, opts, ctx, signal)
    : new AndroidExploreDriver(new DeviceBroker(binding.deviceId, pkg, ctx.guard, signal), opts);
  await device.ready();
  const port = originReversePort(job.environment?.config?.origin);
  const portSpec = port ? `tcp:${port}` : null;
  let addedReverse = false;
  const cleanup = async () => {
    const mayCleanUp = !signal?.aborted && (!ctx.guard || ctx.guard.valid());
    await device.close({removeForward: mayCleanUp}).catch(() => undefined);
    if (mayCleanUp && addedReverse && portSpec) await device.reverseRemove(portSpec).catch(() => undefined);
  };
  try {
    if (portSpec) {
      const list = await device.reverseList();
      if (list.code) throw Error('Could not inspect Android reverse mappings');
      const existing = list.stdout.trim().split('\n').map(l => l.trim().split(/\s+/)).find(p => p.at(-2) === portSpec);
      if (existing && existing.at(-1) !== portSpec) throw Error(`Android loopback port ${port} is already mapped to another host port`);
      if (!existing) {
        if ((await device.reverseAdd(portSpec)).code) throw Error(`Could not forward the loopback origin port ${port}`);
        addedReverse = true;
      }
    }
    if (job.input?.clearState === true) {
      if ((await device.clearPackage()).code) throw Error('Could not clear the granted package');
    }
    await device.launchAndWait(true);
    // Action geometry comes from the real display, as in the explore setup. Without it the driver keeps its 720x1280
    // default and drops every control whose centre lies outside that box: on a 1080x2400 phone (P4, 2026-12-03) the
    // "Add to cart" button and the thread composer were on screen and in the labels, yet "No control labelled …".
    await device.readDisplay();
    const steps = cfg?.authSteps ?? [];
    const creds: Creds = ctx.account ?? {};
    if (steps.length) {
      const prefixes = cfg?.authRoutePrefixes ?? DEFAULT_AUTH_PREFIXES;
      const route = (await device.observe(signal)).route;
      if (!route || prefixes.some(p => route.startsWith(p))) {
        // Signed out after launch: the role must sign in with its own synthetic account, or the run cannot start.
        const r = await runAuthSteps(device, steps, creds, {authPrefixes: prefixes, signal, sleep: deps.sleep});
        if (!r.ok) throw Error(`Sign-in of role ${binding.role.id} (${binding.role.account}) failed: ${r.reason}`);
      }
    }
    return new AndroidScenarioDriver(device, cleanup);
  } catch (e) {
    await cleanup();
    throw e;
  }
}

/** Called once at worker start (`packages/worker/src/index.ts`): the drivers this worker can lease for scenarios. */
export function registerWorkerScenarioDrivers() {
  registerScenarioDriver('android', (binding, job, signal, ctx) => createAndroidScenarioDriver(binding, job, signal, ctx));
}

import {setTimeout as delay} from 'node:timers/promises';
import type {Assertion, MobileFaultProfile} from '../../../../contracts/src/index.ts';
import type {FlutterBridge} from '../../android/flutter-bridge.ts';
import type {ExploreStepAction, ExploreStepRecord} from './explore-graph.ts';
import type {WalkerSnapshot} from './explore-fastcheck.ts';
import {describeControl, safeLabel} from './finding-text.ts';

export const DEFAULT_TOXIPROXY_URL = 'http://127.0.0.1:18474';

export type FetchLike = (input: string, init?: RequestInit) => Promise<{ok: boolean; status: number; json: () => Promise<any>; text: () => Promise<string>}>;

export type FaultUxCheckResult = {
  check: 'infinite-spinner-guard' | 'retry-recovery' | 'duplicate-submit-guard';
  route: string;
  status: 'passed' | 'failed' | 'skipped';
  detail: string;
  screenshotRef?: string;
};

export type FaultUxReport = {
  profile: MobileFaultProfile;
  status: 'completed' | 'skipped' | 'blocked';
  toxiproxyUrl: string;
  proxyName?: string;
  toxicsCleaned: boolean;
  reason?: string;
  checks: FaultUxCheckResult[];
};

/** Enforce that Toxiproxy control API is strictly loopback (`127.0.0.1` or `localhost`). */
export function assertLoopbackToxiproxyUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
    throw Error(`Refusing non-loopback Toxiproxy URL: ${rawUrl}`);
  }
  return parsed;
}

/** Build the Toxiproxy toxic payload for a given M6 fault profile. */
export function toxicSpecForProfile(profile: Exclude<MobileFaultProfile, 'none'>): {
  name: string;
  type: string;
  stream: 'downstream';
  toxicity: number;
  attributes: Record<string, number>;
} {
  if (profile === 'slow-3g') {
    return {
      name: 'ta_m6_slow3g',
      type: 'latency',
      stream: 'downstream',
      toxicity: 1.0,
      attributes: {latency: 800, jitter: 150},
    };
  }
  if (profile === 'timeout') {
    return {
      name: 'ta_m6_timeout',
      type: 'timeout',
      stream: 'downstream',
      toxicity: 1.0,
      attributes: {timeout: 12000},
    };
  }
  return {
    name: 'ta_m6_http500',
    type: 'reset_peer',
    stream: 'downstream',
    toxicity: 1.0,
    attributes: {timeout: 150},
  };
}

export async function listToxiproxyProxies(baseUrl: string, fetchFn: FetchLike = fetch as any): Promise<string[]> {
  assertLoopbackToxiproxyUrl(baseUrl);
  try {
    const r = await fetchFn(`${baseUrl.replace(/\/$/, '')}/proxies`, {signal: AbortSignal.timeout(3000)});
    if (!r.ok) return [];
    const data = await r.json();
    if (!data || typeof data !== 'object') return [];
    return Object.keys(data);
  } catch {
    return [];
  }
}

export async function applyFaultToxic(
  baseUrl: string,
  proxyName: string,
  profile: Exclude<MobileFaultProfile, 'none'>,
  fetchFn: FetchLike = fetch as any,
): Promise<{ok: boolean; toxicName: string; error?: string}> {
  assertLoopbackToxiproxyUrl(baseUrl);
  const spec = toxicSpecForProfile(profile);
  const url = `${baseUrl.replace(/\/$/, '')}/proxies/${encodeURIComponent(proxyName)}/toxics`;
  try {
    const r = await fetchFn(url, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(spec),
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) {
      return {ok: false, toxicName: spec.name, error: `HTTP ${r.status}`};
    }
    return {ok: true, toxicName: spec.name};
  } catch (e: any) {
    return {ok: false, toxicName: spec.name, error: String(e?.message ?? e).slice(0, 120)};
  }
}

export async function removeFaultToxic(
  baseUrl: string,
  proxyName: string,
  toxicName: string,
  fetchFn: FetchLike = fetch as any,
): Promise<boolean> {
  assertLoopbackToxiproxyUrl(baseUrl);
  const url = `${baseUrl.replace(/\/$/, '')}/proxies/${encodeURIComponent(proxyName)}/toxics/${encodeURIComponent(toxicName)}`;
  try {
    const r = await fetchFn(url, {method: 'DELETE', signal: AbortSignal.timeout(5000)});
    return r.ok || r.status === 404;
  } catch {
    return false;
  }
}

const RETRY_LABEL_RE = /\b(?:retry|try again|reload|refresh)\b/i;

/**
 * M6 Phase 6C: Opt-in degraded-network UX resilience pass using local loopback Toxiproxy.
 * Always removes all applied toxics in `finally`, even on abort or exception.
 */
export async function runFaultUxPass(opts: {
  profile: MobileFaultProfile;
  toxiproxyUrl?: string;
  deviceProfile: string;
  routes: string[];
  deadline: number;
  observe: () => Promise<WalkerSnapshot & {rawLabels: string[]}>;
  performAction: (
    action: ExploreStepAction,
    source: ExploreStepRecord['source'],
    reason: string,
    before: WalkerSnapshot & {rawLabels: string[]},
  ) => Promise<{after: WalkerSnapshot & {rawLabels: string[]}; changed: boolean; defects: string[]; stop?: boolean}>;
  ensureBridge: (timeoutMs?: number) => Promise<FlutterBridge | undefined>;
  maybeSnap: (label: string, force?: boolean, meta?: {route?: string; stateId?: string; imeShown?: boolean; displayMode?: string}) => Promise<string | undefined>;
  fetchFn?: FetchLike;
  signal?: AbortSignal;
}): Promise<{report: FaultUxReport; assertions: Assertion[]}> {
  const baseUrl = opts.toxiproxyUrl ?? process.env.TA_TOXIPROXY_URL ?? DEFAULT_TOXIPROXY_URL;
  if (opts.profile === 'none') {
    return {
      report: {profile: 'none', status: 'skipped', toxiproxyUrl: baseUrl, toxicsCleaned: true, reason: 'faultProfile is none', checks: []},
      assertions: [],
    };
  }

  assertLoopbackToxiproxyUrl(baseUrl);
  const fetchFn = opts.fetchFn ?? (fetch as any);
  const proxies = await listToxiproxyProxies(baseUrl, fetchFn);
  if (!proxies.length) {
    return {
      report: {
        profile: opts.profile,
        status: 'skipped',
        toxiproxyUrl: baseUrl,
        toxicsCleaned: true,
        reason: `Loopback Toxiproxy at ${baseUrl} has no active proxies or is not running`,
        checks: [],
      },
      assertions: [],
    };
  }

  const proxyName = proxies[0];
  const appliedToxics: string[] = [];
  const checks: FaultUxCheckResult[] = [];
  const assertions: Assertion[] = [];
  let toxicsCleaned = true;

  try {
    const applied = await applyFaultToxic(baseUrl, proxyName, opts.profile, fetchFn);
    if (!applied.ok) {
      return {
        report: {
          profile: opts.profile,
          status: 'blocked',
          toxiproxyUrl: baseUrl,
          proxyName,
          toxicsCleaned: true,
          reason: `Could not inject ${opts.profile} toxic: ${applied.error}`,
          checks: [],
        },
        assertions: [],
      };
    }
    appliedToxics.push(applied.toxicName);

    const targetRoutes = opts.routes.filter(r => r !== '/unknown').slice(0, 3);
    const curInitial = await opts.observe();
    const probeRoutes = targetRoutes.length ? targetRoutes : [curInitial.route];

    for (const route of probeRoutes) {
      if (opts.signal?.aborted || Date.now() >= opts.deadline) break;
      const b = await opts.ensureBridge(4000);
      if (b && route !== '/unknown') {
        await b.navigate(route, 'go').catch(() => undefined);
        await delay(900, undefined, {signal: opts.signal}).catch(() => undefined);
      }
      const before = await opts.observe();

      if (opts.profile === 'timeout') {
        // Trigger pull-to-refresh under timeout and check if spinner stays stuck past 12s without error state.
        await opts.performAction({kind: 'pull-to-refresh'}, 'recovery', '[fault-ux] pull-to-refresh under timeout', before);
        const pollStart = Date.now();
        let stillSpinning = false;
        while (Date.now() - pollStart < 12_000 && !opts.signal?.aborted && Date.now() < opts.deadline) {
          await delay(3000, undefined, {signal: opts.signal}).catch(() => undefined);
          const br = await opts.ensureBridge(3000);
          const h = br ? await br.uiHealth().catch(() => undefined) : undefined;
          stillSpinning = Boolean(h && h.activeSpinners.count > 0);
          if (!stillSpinning) break;
        }
        if (stillSpinning) {
          const shot = await opts.maybeSnap(`fault-infinite-spinner-${route}`, true, {route: before.route, stateId: before.stateId, displayMode: 'fault-timeout'});
          checks.push({check: 'infinite-spinner-guard', route: before.route, status: 'failed', detail: 'Spinner stayed active >12s under network timeout', screenshotRef: shot});
          assertions.push({
            probe: {surface: 'android', location: before.route, deviceProfile: opts.deviceProfile, defectClass: 'ux-infinite-spinner-under-fault'},
            status: 'failed',
            severity: 'P2',
            signature: `fault-timeout-spinner:${before.route}`,
            title: `Loading spinner remained stuck >12s under network timeout on ${before.route}`,
            ...(shot ? {evidenceRefs: [shot]} : {}),
          });
        } else {
          checks.push({check: 'infinite-spinner-guard', route: before.route, status: 'passed', detail: 'App exited loading state within 12s under timeout'});
        }
      } else if (opts.profile === 'slow-3g') {
        // Double-tap a primary button under 800ms latency to test duplicate submit resilience.
        const primary = before.actions.find(a => a.kind === 'button' && a.enabled && a.label.length >= 2);
        if (primary) {
          const res = await opts.performAction(
            {kind: 'double-tap', actionId: primary.id, label: primary.label, center: primary.center, selector: primary.selector},
            'recovery',
            `[fault-ux slow-3g] double-tap "${primary.label}"`,
            before,
          );
          checks.push({
            check: 'duplicate-submit-guard',
            route: before.route,
            status: res.defects.length ? 'failed' : 'passed',
            detail: res.defects.length ? `Defects observed: ${res.defects.join(', ')}` : `Double-tapped "${primary.label}" under slow-3g cleanly`,
          });
        } else {
          checks.push({check: 'duplicate-submit-guard', route: before.route, status: 'skipped', detail: 'No enabled button on screen'});
        }
      } else if (opts.profile === 'http-500') {
        await opts.performAction({kind: 'pull-to-refresh'}, 'recovery', '[fault-ux http-500] pull-to-refresh', before);
        const afterFault = await opts.observe();
        const retryBtn = afterFault.actions.find(a => RETRY_LABEL_RE.test(`${a.label} ${a.hint}`));
        // Clear toxic and test whether the Retry button recovers cleanly.
        for (const t of appliedToxics.splice(0)) {
          const ok = await removeFaultToxic(baseUrl, proxyName, t, fetchFn);
          if (!ok) toxicsCleaned = false;
        }
        if (retryBtn) {
          const retryRes = await opts.performAction(
            {kind: 'tap', actionId: retryBtn.id, label: retryBtn.label, center: retryBtn.center, selector: retryBtn.selector},
            'recovery',
            `[fault-ux] tap "${retryBtn.label}" after fault cleared`,
            afterFault,
          );
          const stillHasRetry = retryRes.after.actions.some(a => RETRY_LABEL_RE.test(`${a.label} ${a.hint}`));
          if (!retryRes.changed && stillHasRetry) {
            const shot = await opts.maybeSnap(`fault-dead-retry-${before.route}`, true, {route: before.route, stateId: afterFault.stateId, displayMode: 'fault-http500'});
            checks.push({check: 'retry-recovery', route: before.route, status: 'failed', detail: `Tapping ${describeControl(retryBtn.label, 'button')} did not recover the screen after the fault cleared`, screenshotRef: shot});
            assertions.push({
              probe: {surface: 'android', location: before.route, deviceProfile: opts.deviceProfile, defectClass: 'ux-retry-button-broken'},
              status: 'failed',
              severity: 'P2',
              signature: `fault-dead-retry:${before.route}:${safeLabel(retryBtn.label)?.toLowerCase() ?? 'retry-control'}`,
              title: `Tapping ${describeControl(retryBtn.label, 'button')} on ${before.route} after the network fault cleared did not bring the screen back`,
              ...(shot ? {evidenceRefs: [shot]} : {}),
            });
          } else {
            checks.push({check: 'retry-recovery', route: before.route, status: 'passed', detail: `Retry "${retryBtn.label}" recovered cleanly`});
          }
        } else {
          checks.push({check: 'retry-recovery', route: before.route, status: 'skipped', detail: 'No Retry button rendered under fault'});
        }
        // Re-inject toxic if more routes remain.
        if (probeRoutes.indexOf(route) < probeRoutes.length - 1) {
          const re = await applyFaultToxic(baseUrl, proxyName, opts.profile, fetchFn);
          if (re.ok) appliedToxics.push(re.toxicName);
        }
      }
    }
  } finally {
    for (const t of appliedToxics) {
      const ok = await removeFaultToxic(baseUrl, proxyName, t, fetchFn);
      if (!ok) toxicsCleaned = false;
    }
  }

  return {
    report: {
      profile: opts.profile,
      status: 'completed',
      toxiproxyUrl: baseUrl,
      proxyName,
      toxicsCleaned,
      checks,
    },
    assertions,
  };
}

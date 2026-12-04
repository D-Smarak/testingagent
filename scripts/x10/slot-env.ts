// W10 X8.1 — is the fixture backend reachable from the phone for one explore slot?
//
// Why: P2 run 20261203T114340Z-c88a lost the phone → backend path (`adb reverse tcp:18490`) in the middle of a
// slot (m9-baseline seed 3, ~12:52: the home feed, notifications and discover routes turned into "Retry" panels). Every later
// slot, whatever its arm, typed the credentials, tapped "Sign in" and stayed on /sign-in: the request never reached
// the backend, the app's error text is not a control so the state hash did not change, and the bootstrap recorded
// `bootstrapSucceeded=false`. Those 8 slots then counted as 4-route results in the arm medians (2 m9-baseline,
// 3 w10, 3 w10+L2L3), so the arm comparison measured the broken environment, not the explorer.
//
// The harness mapped the reverse port once per packet and never looked again. This module holds the pure decisions;
// the packet layer (`armsRun`) re-checks the mapping before each slot, counts the backend's API requests across it
// (`GET /__stats`, host side; control endpoints are not counted), names the cause of a failed sign-in, retries an
// environment-caused slot once, and keeps a still-failing slot out of the interval by name. A sign-in failure the
// environment does not explain stays in the metric: it could be the arm's own doing (the w10 input model types).

/** True when `adb reverse --list` output maps the device port to the same host port (`tcp:P tcp:P`). */
export function reverseMapped(listStdout: string, port: number): boolean {
  const spec = 'tcp:' + port;
  return listStdout.trim().split('\n').map(l => l.trim().split(/\s+/)).some(p => p.at(-2) === spec && p.at(-1) === spec);
}

export type SlotEnvReason =
  /** The reverse mapping was gone after the slot: the phone could not reach the backend for part of the slot. */
  | 'reverse-lost'
  /** Sign-in failed and no API request reached the backend during the whole slot (mapping present but dead, or app offline). */
  | 'backend-unreachable'
  /** Sign-in failed although requests reached the backend: not explained by the environment (app, input, or credentials). */
  | 'sign-in-not-completed';

export type SlotEnvInput = {
  authenticate: boolean;
  bootstrapSucceeded: boolean;
  /** Backend `/api/` request counter before and after the slot (host side); `null` when it could not be read. */
  apiBefore: number | null;
  apiAfter: number | null;
  /** Reverse mapping present after the slot (`null`: could not be listed). */
  reverseAfter: boolean | null;
};

export type SlotEnvVerdict = {
  /** The slot ran on a broken phone → backend path: it is no measurement of the arm. */
  environmentFailed: boolean;
  reason: SlotEnvReason | null;
  apiRequests: number | null;
};

export function diagnoseSlot(i: SlotEnvInput): SlotEnvVerdict {
  const apiRequests = i.apiBefore === null || i.apiAfter === null ? null : Math.max(0, i.apiAfter - i.apiBefore);
  if (i.reverseAfter === false) return {environmentFailed: true, reason: 'reverse-lost', apiRequests};
  if (!i.authenticate || i.bootstrapSucceeded) return {environmentFailed: false, reason: null, apiRequests};
  if (apiRequests === 0) return {environmentFailed: true, reason: 'backend-unreachable', apiRequests};
  return {environmentFailed: false, reason: 'sign-in-not-completed', apiRequests};
}

/** At most this many runs per slot: the first, plus one retry after the mapping is restored. */
export const SLOT_ATTEMPTS = 2;

export type SlotRowEnv = {
  bootstrapSucceeded: boolean;
  /** Why the sign-in failed, or why the slot is no measurement (null: clean slot). */
  envReason: SlotEnvReason | null;
  apiRequests: number | null;
  /** Reverse mapping restored before an attempt (count over the slot's attempts). */
  reverseRestored: number;
  /** Earlier attempts of this slot that the environment broke, by reason (their evidence is kept under `-attempt-N`). */
  retriedAfter: SlotEnvReason[];
  /** Route count the run observed, kept even when the slot is excluded. */
  routesObserved: number;
};

/**
 * The value the interval uses for a slot. An environment-failed slot (after its retry) is excluded, as an errored
 * slot already is: `routes`/`states` become NaN and the status names the reason, so the pairing drops that seed for
 * both arms instead of comparing a dead backend with a live one.
 */
export function slotMetric(r: {routes: number; states: number; status: string}, v: SlotEnvVerdict): {routes: number; states: number; status: string} {
  if (!v.environmentFailed) return r;
  return {routes: NaN, states: NaN, status: `excluded: environment (${v.reason})`};
}

/** One line for a check's detail: excluded and sign-in-failed slots per arm. Empty when every slot was clean. */
export function envSummary(res: Record<string, {seed: number; status: string; env?: SlotRowEnv}[]>): string {
  const parts: string[] = [];
  for (const [arm, rows] of Object.entries(res)) {
    const excluded = rows.filter(r => r.status.startsWith('excluded: environment')).map(r => `${r.seed} (${r.env?.envReason})`);
    const signIn = rows.filter(r => r.env && !r.env.bootstrapSucceeded && !r.status.startsWith('excluded')).map(r => `${r.seed} (${r.env?.envReason})`);
    const retried = rows.filter(r => r.env?.retriedAfter.length).map(r => `${r.seed}`);
    const bits = [
      excluded.length ? `excluded seeds ${excluded.join(', ')}` : '',
      signIn.length ? `sign-in failed (kept) seeds ${signIn.join(', ')}` : '',
      retried.length ? `retried seeds ${retried.join(', ')}` : '',
    ].filter(Boolean);
    if (bits.length) parts.push(`${arm}: ${bits.join('; ')}`);
  }
  return parts.join(' | ');
}

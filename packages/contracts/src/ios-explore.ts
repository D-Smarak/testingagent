/**
 * D-42 — the `ios-explore` job (pure contracts; no I/O).
 *
 * The C6 iOS explorer (`packages/worker/src/ios/explore-ios.ts`: the Android explorer's screen graph, rule frontier,
 * deny list and staging touch rules, driven through the in-app companion) as a job the coordinator queues and a Mac
 * worker leases. The rules, all fail-closed, on top of `decide()` (which runs first and unchanged):
 *  - the device is an `ios:simulator:*` simulator with a coordinator grant for the bundle (`ios-grants.ts`); routing
 *    sends the job only to the darwin worker that owns it and reports iOS devices (`worker-routing.ts`);
 *  - the bundle is a grantable iOS id: the TestingAgent fixture id on `local`/`qa`, or the D-28 bundle
 *    (`D28_IOS_BUNDLE_ID`, the `prod_phase1` build whose backend is `staging-live`) on `staging` only;
 *  - on `staging` (`staging-live`): a public https origin, the sign-in role is a TestingAgent test account, app data is
 *    never cleared, only the deterministic rule walker runs (no model-chosen input), the deny pattern is the staging
 *    Flutter target's, and steps are paced under the environment's request ceiling. Data class 1 comes from the
 *    environment (`jobDataClass`), never from the job.
 * Results use the `mobile-explore` shapes (assertions with a probe, coverage rows, screenshots as evidence), so
 * findings, clusters, the digest and exports treat both platforms alike.
 */
import {z} from 'zod';
import {D28_IOS_BUNDLE_ID} from './android.ts';
import {D28_IOS_ENVIRONMENT_KINDS, IOS_DEVICE_ID, TA_SIMULATOR_NAME, isD28IOSBundleId, isGrantableIOSBundleId} from './ios-grants.ts';
import {isTestAccountRef} from './policy.ts';
import {stagingHttpsOrigin} from './staging-lane.ts';

export const IOS_EXPLORE_ENGINE = 'ios-explore';
export const IOS_EXPLORE_LANES = ['staging-live', 'qa-clone', 'local'] as const;
export type IosExploreLane = (typeof IOS_EXPLORE_LANES)[number];

/** Job input of `ios-explore`. Strict: an unknown key (secrets, clearState:true, a model strategy) is refused. */
export const iosExploreInputSchema = z.strictObject({
  /** The C6 explorer: rule frontier re-ranked by the persistent action-value learner. No model, no free text. */
  strategy: z.literal('rule').default('rule'),
  maxSteps: z.number().int().min(1).max(300).default(40),
  maxMinutes: z.number().min(0.5).max(30).default(6),
  /** Jitter seed (recorded in the summary for replay); random when absent. */
  seed: z.number().int().min(0).max(0x7fffffff).optional(),
  /** The C6 explorer never clears app data (and a staging device job must not). */
  clearState: z.literal(false).default(false),
  /** Account role of the environment the app is signed in as; defaults to the environment's Flutter target role. */
  authRole: z.string().min(1).max(40).optional(),
  /** What the person asked for (prompt bar); recorded with the run. */
  goals: z.array(z.string().min(4).max(240)).max(12).optional(),
});
export type IosExploreInput = z.infer<typeof iosExploreInputSchema>;

/** The explorer lane for an environment kind (`production` and unknown kinds have none). */
export function iosLaneOf(kind: unknown): IosExploreLane | undefined {
  return kind === 'staging' ? 'staging-live' : kind === 'qa' ? 'qa-clone' : kind === 'local' ? 'local' : undefined;
}

type FlutterTargetLike = {kind?: string; id?: string; environment?: string; explorer?: {denyActionPattern?: string; authRole?: string}};
const flutterTargets = (project: any): FlutterTargetLike[] => (project?.targets ?? []).filter((t: any) => t?.kind === 'flutter');

/** The sign-in role: the job's, else the role of the environment's Flutter target, else that of any Flutter target. */
export function iosExploreAuthRole(project: any, environmentName: string, input: {authRole?: string}): string {
  const targets = flutterTargets(project);
  return input.authRole ?? targets.find(t => t.environment === environmentName)?.explorer?.authRole ?? targets.find(t => t.explorer?.authRole)?.explorer?.authRole ?? 'userA';
}

/**
 * The deny pattern of the C6 explorer for a lane: the mobile (Flutter) target's pattern, and on `staging-live` also the
 * staging Flutter target's own pattern, which carries the W11 rules (rows of people, counted lists, number-only
 * controls, "message", bookmark, ...). The explorer adds `STAGING_EXTRA_DENY` itself.
 */
export function iosDenyPattern(project: any, lane: IosExploreLane, stagingEnvironment = 'staging-live'): string {
  const flutter = flutterTargets(project).filter(t => t.explorer?.denyActionPattern);
  const base = flutter[0]?.explorer?.denyActionPattern;
  if (!base) throw Error('No Flutter explorer config with a denyActionPattern in the project');
  const stg = lane === 'staging-live' ? flutter.find(t => t.environment === stagingEnvironment)?.explorer?.denyActionPattern : undefined;
  return stg && stg !== base ? `${base}|${stg}` : base;
}

/**
 * Minimum time per explorer step on `staging-live`: one step may cause several app requests (assume up to 4), so
 * steps are paced to stay under the environment's per-device ceiling (`maxRequestsPerMinute`, at most 120 on staging).
 * The fleet's staging health gate stays the hard limit. 0 elsewhere.
 */
export function iosStepFloorMs(lane: IosExploreLane, maxRequestsPerMinute: unknown): number {
  if (lane !== 'staging-live') return 0;
  const rpm = Math.min(120, Math.max(1, Number(maxRequestsPerMinute) || 60));
  return Math.ceil((60_000 * 4) / rpm);
}

export type IosExploreLaneDecision = {allowed: true; lane: IosExploreLane} | {allowed: false; code: string; reason: string};

/** May this `ios-explore` job run on this environment, device and bundle? Checked at creation, lease and on the worker. */
export function iosExploreLaneDecision(o: {environmentKind: unknown; origin?: unknown; accounts?: unknown; authRole: string; bundleId: unknown; deviceId: unknown}): IosExploreLaneDecision {
  const deny = (code: string, reason: string): IosExploreLaneDecision => ({allowed: false, code, reason});
  const lane = iosLaneOf(o.environmentKind);
  if (!lane) return deny('ios-explore-lane', `ios-explore has no lane for a ${String(o.environmentKind ?? 'missing')} environment`);
  const m = typeof o.deviceId === 'string' ? IOS_DEVICE_ID.exec(o.deviceId) : null;
  if (!m || m[1] !== 'simulator') return deny('ios-explore-device', 'ios-explore runs on an ios:simulator:* simulator only');
  if (!isGrantableIOSBundleId(o.bundleId)) return deny('ios-bundle-denied', `iOS bundle ${String(o.bundleId ?? 'none').slice(0, 120)} is not grantable`);
  if (isD28IOSBundleId(o.bundleId)) {
    if (!D28_IOS_ENVIRONMENT_KINDS.includes(String(o.environmentKind)))
      return deny('ios-bundle-scope', `${D28_IOS_BUNDLE_ID} (D-28) talks to staging-live: it runs only on a staging environment`);
  } else if (lane === 'staging-live') return deny('ios-bundle-scope', `Bundle ${String(o.bundleId)} is not a staging build`);
  if (lane === 'staging-live') {
    if (!stagingHttpsOrigin(o.origin)) return deny('staging-origin', 'The staging lane needs a public https:// origin with nothing else');
    const ref = o.accounts && typeof o.accounts === 'object' ? (o.accounts as Record<string, unknown>)[o.authRole] : undefined;
    if (!isTestAccountRef(ref)) return deny('staging-test-accounts-required', `Role ${o.authRole} is not a test account of this staging environment`);
  }
  return {allowed: true, lane};
}

// ------------------------------------------------------------------------------------------------------------------
// Prompt planner hook. `packages/contracts/src/prompt-plan.ts` (dashboard prompt bar) is not on master yet: when it
// lands, it calls `mentionsIOS(text)` and, when true, `planIosExplore(...)` for the job body. The dashboard's iOS tab
// (NewSession.tsx) uses the same function today.
// ------------------------------------------------------------------------------------------------------------------

/** Words that send a prompt to the iOS simulator. */
export const IOS_PROMPT_WORDS = /\b(?:ios|iphone|ipad|simulator|xcode|apple)\b/i;
export const mentionsIOS = (text: unknown) => typeof text === 'string' && IOS_PROMPT_WORDS.test(text);
/** The Mac's TestingAgent simulator (mac-lab, D-42). */
export const DEFAULT_IOS_SIMULATOR = 'ta-iphone';
export const IOS_EXPLORE_EFFORT = {
  low: {maxSteps: 15, maxMinutes: 4},
  medium: {maxSteps: 30, maxMinutes: 8},
  high: {maxSteps: 60, maxMinutes: 15},
} as const;

export type PlannerDevice = {id: string; platform?: string | null; kind?: string | null; info?: {status?: string; name?: string} | null; grants?: readonly string[] | null; last_seen?: string | null};

/** Connected iOS simulators granted for the bundle, `ta-iphone` first, then other `ta-*` simulators by name. */
export function iosPlannerDevices(devices: readonly PlannerDevice[], bundleId = D28_IOS_BUNDLE_ID, now = Date.now()): PlannerDevice[] {
  return devices
    .filter(d => d.platform === 'ios' && d.kind === 'simulator' && IOS_DEVICE_ID.test(d.id) && d.id.startsWith('ios:simulator:'))
    .filter(d => d.info?.status === 'connected' && (!d.last_seen || now - new Date(d.last_seen).getTime() < 90_000))
    .filter(d => TA_SIMULATOR_NAME.test(String(d.info?.name ?? '')) && (d.grants ?? []).includes(bundleId))
    .sort((a, b) => Number(b.info?.name === DEFAULT_IOS_SIMULATOR) - Number(a.info?.name === DEFAULT_IOS_SIMULATOR) || String(a.info?.name).localeCompare(String(b.info?.name)));
}

export type IosExplorePlan =
  | {ok: true; job: {engine: 'ios-explore'; environment: string; targetId?: string; deviceId: string; packageName: string; input: IosExploreInput}; deviceName: string}
  | {ok: false; reason: string};

/**
 * Plan an `ios-explore` run from a prompt: the D-28 build on the project's staging environment (its backend), on the
 * granted `ta-iphone` simulator (or another granted `ta-*` simulator). The coordinator re-checks everything.
 */
export function planIosExplore(o: {goal: string; effort?: keyof typeof IOS_EXPLORE_EFFORT; project: any; devices: readonly PlannerDevice[]; deviceId?: string; now?: number}): IosExplorePlan {
  const goal = o.goal.trim();
  if (goal.length < 4) return {ok: false, reason: 'Describe what to test on the iPhone simulator.'};
  const env = (o.project?.environments ?? []).find((e: any) => D28_IOS_ENVIRONMENT_KINDS.includes(e?.kind));
  if (!env) return {ok: false, reason: 'This project has no staging environment for the iOS build (D-28: its backend is staging-live).'};
  const devices = iosPlannerDevices(o.devices, D28_IOS_BUNDLE_ID, o.now);
  const device = devices.find(d => d.id === o.deviceId) ?? devices[0];
  if (!device) return {ok: false, reason: `No connected ta-* iOS simulator with a grant for ${D28_IOS_BUNDLE_ID}. Start ${DEFAULT_IOS_SIMULATOR} on the Mac and allow TestingAgent on it.`};
  const target = flutterTargets(o.project).find(t => t.environment === env.name) ?? flutterTargets(o.project)[0];
  const input = iosExploreInputSchema.parse({goals: [goal.slice(0, 240)], ...IOS_EXPLORE_EFFORT[o.effort ?? 'medium']});
  return {ok: true, deviceName: String(device.info?.name), job: {engine: 'ios-explore', environment: env.name, ...(target?.id ? {targetId: target.id} : {}), deviceId: device.id, packageName: D28_IOS_BUNDLE_ID, input}};
}

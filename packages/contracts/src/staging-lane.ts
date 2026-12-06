/**
 * W11 (D-36, CONTRACTS.md §4 "W11 amendment") — the staging device lane (pure policy; no I/O).
 *
 * The real app's `.stg` build, built plainly (no TestingAgent overlay, no injected config), talks to the real staging
 * server over real TLS. `apk-import` registers such an APK for a `staging` environment, and the device engines that
 * D-36 names run it on a granted device. This module is the one narrow exception to the loopback-HTTPS build rules:
 *
 *  - the environment kind is exactly `staging` (never local, qa, production or anything unknown);
 *  - the engine is `apk-import` (registration) or one of the D-36 device engines;
 *  - the origin is `https://<public host>` (no loopback host, no credentials, path, query or fragment);
 *  - the package is on the exact Android allowlist, is a flavor of the project's Flutter target, and is not the
 *    TestingAgent pilot package (`internal.testingagent.pilot`, synthetic lanes only);
 *  - the build identity pins the APK by sha256 and records `environmentKind: 'staging'`, `transport: 'staging-tls'`,
 *    the origin, no certificate pin and `syntheticEnvironmentVerified: false` (it is not a synthetic environment).
 *
 * The identity check is symmetric: a staging identity is refused on a local/qa lane and a synthetic (loopback) identity
 * is refused on staging. Production is refused everywhere. Policy (`decide()`) still runs first and unchanged.
 */
import {isAllowlistedPackage} from './android.ts';
import type {Engine} from './engines.ts';
import {isLoopbackHost} from './environment.ts';

/** The TestingAgent pilot package (on the Android allowlist for synthetic lanes only): never on staging. */
export const PILOT_PACKAGE = 'internal.testingagent.pilot';

export const STAGING_TRANSPORT = 'staging-tls';

/** The device engines D-36 lets run against `staging-live` (CONTRACTS.md §4 W11 amendment, device row). */
export const STAGING_DEVICE_LANE_ENGINES: readonly Engine[] = ['mobile-explore', 'mobile-flow', 'session-mobile', 'repro-gate-mobile', 'install'];
/** Engines whose Flutter target may be resolved on a `staging` environment: the device engines plus build registration. */
export const STAGING_FLUTTER_ENGINES: readonly Engine[] = ['apk-import', ...STAGING_DEVICE_LANE_ENGINES];

export type StagingLaneDecision = {allowed: true; origin: string} | {allowed: false; reason: string};

/** A public HTTPS origin (`https://host[:port]`) and nothing else, or undefined. Loopback hosts never qualify. */
export function stagingHttpsOrigin(origin: unknown): URL | undefined {
  if (typeof origin !== 'string') return undefined;
  let url: URL;
  try { url = new URL(origin); } catch { return undefined; }
  if (url.protocol !== 'https:' || !url.hostname || isLoopbackHost(url.hostname.replace(/^\[|\]$/g, '')) || url.hostname === '0.0.0.0') return undefined;
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return undefined;
  return url;
}

/**
 * May this job use the staging device lane? `flavorPackages` are the packages of every flavor of the project's Flutter
 * target; `packageName` is the job's (or the APK's) package.
 */
export function stagingLaneDecision(o: {environmentKind: unknown; engine: unknown; origin: unknown; flavorPackages: readonly string[]; packageName: unknown}): StagingLaneDecision {
  if (o.environmentKind !== 'staging') return {allowed: false, reason: `The staging device lane needs a staging environment (got ${String(o.environmentKind ?? 'none')})`};
  if (!STAGING_FLUTTER_ENGINES.includes(o.engine as Engine)) return {allowed: false, reason: `Engine ${String(o.engine ?? 'none')} does not run on the staging device lane`};
  const url = stagingHttpsOrigin(o.origin);
  if (!url) return {allowed: false, reason: 'The staging device lane needs a public https:// origin with nothing else (no loopback host, path, query or credentials)'};
  if (typeof o.packageName !== 'string' || !isAllowlistedPackage(o.packageName) || o.packageName === PILOT_PACKAGE)
    return {allowed: false, reason: `Package ${String(o.packageName ?? 'none')} is not an allowlisted app package for the staging lane`};
  if (!o.flavorPackages.includes(o.packageName)) return {allowed: false, reason: `Package ${o.packageName} is not a flavor of this project's Flutter target`};
  return {allowed: true, origin: url.origin};
}

/**
 * Build mode of a staging import. It is deliberately not `uploaded`: the coordinator's `buildJobId: "latest"` picks only
 * `debug`/`uploaded` builds, so a staging APK is never chosen implicitly for a local job (it would be refused there);
 * staging jobs name their build by id and sha256.
 */
export const STAGING_BUILD_MODE = 'staging-upload';

/** The identity fields that mark an APK as registered for the staging lane (no certificate pin, not synthetic). */
export function stagingIdentityFields(origin: string) {
  return {environmentKind: 'staging', lane: 'staging', transport: STAGING_TRANSPORT, mode: STAGING_BUILD_MODE, origin, pinnedSha256: null, syntheticEnvironmentVerified: false} as const;
}

/** Is this a staging-lane identity (by any of its markers)? Used to refuse it on every other lane. */
export const isStagingIdentity = (identity: any) =>
  Boolean(identity && typeof identity === 'object' && (identity.environmentKind === 'staging' || identity.lane === 'staging' || identity.transport === STAGING_TRANSPORT));

/**
 * A staging device job refuses to clear app data on its own, in addition to `decide()`: `clearState` must be exactly
 * `false` (an omitted value means "clear" for `mobile-explore`). Undefined result = allowed.
 */
export function stagingClearStateRefusal(environmentKind: unknown, clearState: unknown): string | undefined {
  if (environmentKind === 'staging' && clearState !== false) return 'A staging device job must set clearState:false (app data is never cleared on staging)';
  return undefined;
}

/**
 * Staging text-entry rule: the explorer never types into a field that could post text to another person, because many
 * composers send with an icon-only button that the label rules cannot see. Matched (case-insensitive) against the
 * field's label, hint and content-description/identifier; the phrases come from the app's own hint texts. Search
 * fields stay allowed (`STAGING_SEARCH_FIELD`); the sign-in fields (e-mail, password) match nothing here.
 */
export const STAGING_COMPOSER_FIELD = /say something|write a|add a comment|add a caption|type something|share a thought|message|comment|reply|caption|review|description|title|\bbio\b/i;
export const STAGING_SEARCH_FIELD = /\bsearch\b/i;
/**
 * Phone-number fields (CONTRACTS.md §4 W11: no SMS to numbers the team does not own). The rule walker types a made-up
 * number into such a field when the account has none, and a "verify your phone" screen would then make the staging
 * server text a one-time code to a stranger. Refused before every other rule; a field that also names e-mail ("Email
 * or phone") stays allowed, because the walker types the e-mail there. OTP/verification-code fields stay allowed.
 * (The uiautomator dump does not expose the Android input type, so the label, hint and identifier decide.)
 */
// Covers every field `ruleTextForField` (explore-graph.ts) fills with its phone sample (`/phone|mobile|contact/`), by construction.
export const STAGING_PHONE_FIELD = /phone|mobile|msisdn|contact|\bcell\b/i;
const EMAIL_FIELD = /e-?mail/i;
/** Fields that hold an account's sign-in data. On the staging lane only the manifest's sign-in steps type into them. */
export const STAGING_CREDENTIAL_FIELD = /e-?mail|password|passcode/i;

/** The explorer's synthesized fallback label for a control with no real text (`textField@(460,2160)`): not a label. */
export const SYNTHESIZED_CONTROL_LABEL = /^[a-zA-Z]+@\(\d+,\d+\)$/;

/** The real texts among a control's label, hint, description and identifier (blank and synthesized ones dropped). */
export const realControlTexts = (texts: readonly (string | undefined | null)[]): string[] =>
  texts.filter((t): t is string => typeof t === 'string' && t.trim().length > 0 && !SYNTHESIZED_CONTROL_LABEL.test(t.trim()));

/** Why text entry into this field is refused on the staging lane, or undefined when it is allowed. */
export function stagingTextEntryRefusal(fieldTexts: readonly (string | undefined | null)[]): string | undefined {
  const texts = realControlTexts(fieldTexts);
  // Fail closed: a field with no label, hint or description could be a composer.
  if (!texts.length) return 'Text entry into an unlabeled field is skipped on the staging lane';
  const phone = texts.find(t => STAGING_PHONE_FIELD.test(t));
  if (phone && !texts.some(t => EMAIL_FIELD.test(t))) return `Text entry into a phone-number field ("${phone.slice(0, 60)}") is skipped on the staging lane (no SMS to numbers the team does not own)`;
  if (texts.some(t => STAGING_SEARCH_FIELD.test(t))) return undefined;
  const hit = texts.find(t => STAGING_COMPOSER_FIELD.test(t));
  return hit ? `Text entry into a composer field ("${hit.slice(0, 60)}") is skipped on the staging lane` : undefined;
}

/**
 * Staging tap rule: an icon-only control (no real label, hint, content-description or identifier) cannot be checked
 * against the deny pattern (in this app those are like, follow, gift, send), so it is not tapped on staging.
 */
export function stagingTapRefusal(target: {label?: string; hint?: string; identifier?: string; unlabeled?: boolean} | undefined): string | undefined {
  if (!target) return 'A tap with no located control is skipped on the staging lane';
  if (target.unlabeled || !realControlTexts([target.label, target.hint, target.identifier]).length)
    return 'A tap on an unlabeled (icon-only) control is skipped on the staging lane';
  return undefined;
}

/** Only the deterministic rule walker runs on staging for now (the `ai` and `fast-check` arms type free text). */
export const STAGING_EXPLORE_STRATEGIES: readonly string[] = ['rule'];

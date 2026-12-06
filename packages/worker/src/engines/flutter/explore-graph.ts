import crypto from 'node:crypto';
import {CONTROL_SLOT_PREFIX} from '../../../../contracts/src/exploration-memory.ts';
import type {BridgeNode, BridgeSnapshot} from '../../android/flutter-bridge.ts';
import {compileFlow} from '../../android/flow.ts';
import type {Bounds} from '../../android/diagnostics.ts';

export type ScreenSize = {width: number; height: number; statusBarPx?: number};

export type ExploreActionKind = 'textField' | 'button' | 'checkbox' | 'tap';

export type ExploreAction = {
  id: string;
  controlKey: string;
  kind: ExploreActionKind;
  label: string;
  hint: string;
  identifier: string;
  value?: string;
  obscured: boolean;
  focused: boolean;
  enabled: boolean;
  box: Bounds;
  center: [number, number];
  /** Maestro-subset selector for deterministic replay export, when uniquely addressible. */
  selector?: string | {text?: string; id?: string; className?: string};
  logicalSize?: {width: number; height: number};
  /**
   * W11 staging lane: true when the control has no real label, hint, content-description or identifier, so `label` is
   * the synthesized `kind@(x,y)` fallback. Absent otherwise.
   */
  unlabeled?: true;
};

export type PlatformNode = {
  box: Bounds;
  labels: string[];
  id?: string;
  className?: string;
  focused: boolean;
};

export type ExploreStepAction =
  | {kind: 'tap'; actionId: string; label: string; center: [number, number]; selector?: ExploreAction['selector']}
  | {kind: 'double-tap'; actionId: string; label: string; center: [number, number]; selector?: ExploreAction['selector']}
  | {kind: 'long-press'; actionId: string; label: string; center: [number, number]; selector?: ExploreAction['selector']}
  | {kind: 'type'; actionId: string; label: string; center: [number, number]; text: string; redactedText?: string; isSecret?: boolean; selector?: ExploreAction['selector'];
      /** Set only by a manifest sign-in step that chose its field by position on the anchored sign-in form (`index` + `whenVisible`). */
      authStep?: true}
  | {kind: 'scroll'; direction: 'DOWN' | 'UP'}
  | {kind: 'swipe'; direction: 'LEFT' | 'RIGHT'}
  | {kind: 'pull-to-refresh'}
  | {kind: 'ime-submit'; key?: 'ENTER' | 'SEARCH'}
  | {kind: 'back'; count?: number}
  | {kind: 'hide-keyboard'}
  | {kind: 'open-link'; url: string}
  | {kind: 'relaunch'};

/** Physical-device safe pull-to-refresh coordinates: always starts below 22% of screen height to avoid the Android notification shade. */
export function pullToRefreshCoords(screen: {width: number; height: number}): {x: number; y1: number; y2: number; durationMs: '650'} {
  const x = Math.round(screen.width / 2);
  const minTop = Math.ceil(screen.height * 0.22);
  const y1 = Math.max(minTop, Math.round(screen.height * 0.28));
  const y2 = Math.max(y1 + 120, Math.round(screen.height * 0.72));
  return {x, y1, y2: Math.min(screen.height - 20, y2), durationMs: '650'};
}

export type ExploreStepRecord = {
  step: number;
  at: string;
  source: 'bootstrap' | 'rule' | 'l2' | 'fast-check' | 'ai' | 'recovery' | 'recipe';
  fromRoute: string;
  fromState: string;
  action: ExploreStepAction;
  toRoute: string;
  toState: string;
  changed: boolean;
  reason?: string;
  inputVia?: 'adb' | 'bridge';
  inputAccepted?: boolean;
  keyboardShown?: boolean;
  foregroundLost?: boolean;
  apiRequestsDelta?: number;
  defects?: string[];
  /** W11 Y1.2: a `recipe` record is a relaunch plus these steps, replayed without a model call (not one record per step). */
  recipe?: {route: string | null; steps: ExploreStepAction[]; ok: boolean};
};

export type GraphNode = {
  stateId: string;
  route: string;
  firstSeenStep: number;
  visits: number;
  imeShown: boolean;
  actionKeys: string[];
  /**
   * Control keys of the latest observation of this state only. `actionKeys` is the union over all visits (including
   * controls seen only after a scroll), so BFS uses this one: a frontier it cannot see on arrival is not a frontier.
   */
  visibleActionKeys?: string[];
  triedActionKeys: Set<string>;
  /** Template saturation only: control key -> slot from its latest observation. */
  slots?: Record<string, string>;
  scrolledDown: boolean;
  screenshotRef?: string;
  sampleLabels: string[];
};

export type GraphEdge = {
  fromState: string;
  toState: string;
  actionKey: string;
  label: string;
  kind: ExploreStepAction['kind'];
  count: number;
  changed: boolean;
};

const sha12 = (raw: string) => crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);

/** Normalize volatile numbers, timestamps, durations and hex/UUID tokens for stable state hashing. */
export function normalizeTextForHash(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '<time>')
    .replace(/\b\d+(?:\.\d+)?\s*[kmb]\b/g, '<n>')
    .replace(/\b(?:rs\.?|npr|\$)\s*[\d,]+(?:\.\d+)?\b/g, '<amt>')
    .replace(/[\d\u0966-\u096f]+(?:[.,][\d\u0966-\u096f]+)*/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/** Normalize route patterns so concrete numeric/UUID segments collapse cleanly. */
export function normalizeRoute(route: string | null | undefined): string {
  if (!route || !route.trim()) return '/unknown';
  return route
    .trim()
    .split('?', 1)[0]
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':uuid')
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .slice(0, 180);
}

/**
 * DroidBot/Ape-inspired abstract state hash: route pattern + IME state + deduplicated structural
 * widget signatures (kind + normalized text/hint/id + coarse screen band). Resistant to live counters,
 * animations, and scrolling feed item churn.
 */
export function abstractStateHash(route: string, actions: Pick<ExploreAction, 'kind' | 'label' | 'hint' | 'identifier' | 'enabled' | 'center'>[], imeShown: boolean, screenHeight = 1280): {stateId: string; hash: string} {
  const normRoute = normalizeRoute(route);
  const sigs = new Set<string>();
  for (const a of actions) {
    const band = a.center[1] < screenHeight * 0.16 ? 'top' : a.center[1] > screenHeight * 0.85 ? 'bottom' : 'mid';
    const text = normalizeTextForHash(a.label || a.hint || a.identifier || '');
    sigs.add(`${a.kind}|${band}|${a.enabled ? '1' : '0'}|${text}`);
  }
  const canonical = `${normRoute}\u0000ime=${imeShown ? 1 : 0}\u0000${[...sigs].sort().join('\n')}`;
  const hash = sha12(canonical);
  return {stateId: `${normRoute}#${hash}`, hash};
}

const cleanLabel = (s: string) => s.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

/**
 * Identifier shapes split into words (`follow_button`, `followButton`, `btn.follow` become `follow button`, ...). To a
 * RegExp `_`, digits and letters are all word characters, so a word-bounded deny rule such as `\bfollow\b` does not see
 * `follow_button` as written.
 */
export const splitIdentifierWords = (text: string): string =>
  text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/[_\-.:/]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * True when any text of a control matches the project's deny pattern. Fail closed, on every lane:
 *  - every text is tested, not only the one shown as the label (a control labelled "+" with the identifier
 *    `follow_button` is a follow control);
 *  - each text is tested in full, not cut to the display length;
 *  - each text is tested as written and with identifier shapes split into words.
 */
export function controlDenied(denyRegex: RegExp, texts: readonly (string | undefined | null)[]): boolean {
  const hit = (text: string) => { denyRegex.lastIndex = 0; return denyRegex.test(text); };
  for (const raw of texts) {
    if (typeof raw !== 'string') continue;
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (hit(text)) return true;
    const words = splitIdentifierWords(text);
    if (words !== text && hit(words)) return true;
  }
  return false;
}

/** An Android resource id without its `package:id/` prefix (the package name is not a text of the control). */
const resourceIdName = (id: string | undefined): string => (id ?? '').replace(/^[\w.]+:id\//, '');

export const boxIntersects = (a: Bounds, b: Bounds): boolean =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

export type SmallTouchTargetFinding = {label: string; widthDp: number; heightDp: number; center: [number, number]};
export type UnlabeledInteractiveFinding = {kind: ExploreActionKind; center: [number, number]; box: Bounds; widthDp: number; heightDp: number};
export type DoubledLabelFinding = {label: string; repeatedToken: string; center: [number, number]};

/**
 * Detect doubled semantics labels such as `"Home Home"`, `"Shop Shop"`, or `"Live Streams Live Streams"`,
 * which commonly happen when Flutter merges duplicate Text + Semantics labels on navigation items.
 */
export function detectDoubledSemanticsLabel(raw: string): string | undefined {
  // Check raw newline-separated identical halves first (e.g. "Home\nHome" from merged Semantics + Text).
  const rawLines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (rawLines.length === 2 && rawLines[0].length >= 2 && rawLines[0].toLowerCase() === rawLines[1].toLowerCase()) {
    return rawLines[0];
  }
  const clean = cleanLabel(raw).replace(/\s+Tab\s+\d+\s+of\s+\d+$/i, '').trim();
  if (clean.length < 5) return undefined;
  const fullRepeat = /^(.{2,45}?)\s+\1$/i.exec(clean);
  if (fullRepeat) return fullRepeat[1];
  return undefined;
}

/**
 * True when a UI label looks like volatile per-item feed/product/media content (prices, view counts,
 * user handles, audio attributions, or long captions) rather than stable app chrome/navigation.
 */
export function isDynamicContentLabel(raw: string): boolean {
  const s = cleanLabel(raw);
  if (!s) return true;
  if (/^[\d\s.,:%+#-]+$/.test(s)) return true;
  if (/(?:\b(?:rs\.?|npr|inr|usd|eur)\s*|\$|€|£)\s*\d[\d,]*(?:\.\d+)?/i.test(s)) return true;
  if (/@[a-z0-9_.-]{2,}/i.test(s)) return true;
  // D-42: hashtags are user content.
  if (/(?:^|[^\w&])#[\p{L}\p{N}_]{2,}/u.test(s)) return true;
  if (/\bopen sound\s*:/i.test(s)) return true;
  if (/\b(?:sound|track|audio|video|post|reel)\b.*\bby\s+\S+/i.test(s)) return true;
  if (/\b\d{3,}\b/.test(s)) return true;
  if (/\b\d+(?:\.\d+)?\s*[kmb]\b/i.test(s)) return true;
  if (/\b(?:just watched|watching now|live now|views?|likes?|shares?|followers?|following|subscribers?|ago)\b/i.test(s)) return true;
  if (/\b\d{1,2}:\d{2}(?::\d{2})?\b/.test(s)) return true;
  if (/\b\d{1,3}%\s*off\b/i.test(s)) return true;
  if (s.length > 52 && s.split(/\s+/).length >= 6) return true;
  return false;
}

/** Substitute GoRouter path params (`:id`, `:username`, `:param(...)`) from seeded defaults for catalog sweeps. */
export function materializeRoutePattern(pattern: string, seeds: Record<string, string> = {}): {
  concretePath: string;
  substitutedParams: Record<string, string>;
} {
  const lowerSeeds = new Map<string, string>();
  for (const [k, v] of Object.entries(seeds)) lowerSeeds.set(k.toLowerCase(), v);
  const substitutedParams: Record<string, string> = {};
  const replaced = pattern.replace(/:(\w+)(\((?:\\.|[^\\()])+\))?/g, (_match, name: string) => {
    const direct = seeds[name] ?? lowerSeeds.get(name.toLowerCase());
    let val = direct;
    if (!val) {
      if (/user.?name|handle|slug/i.test(name)) val = seeds.username ?? lowerSeeds.get('username') ?? 'ta_user';
      else if (/uuid|guid/i.test(name)) val = seeds.uuid ?? '00000000-0000-4000-8000-000000000001';
      else if (/code|token|invite|otp/i.test(name)) val = seeds.code ?? 'TA-SEED-1';
      else if (/query|search|keyword|tag/i.test(name)) val = seeds.query ?? 'test';
      else if (/type|tab|mode|section|status/i.test(name)) val = seeds.type ?? 'all';
      else val = seeds.id ?? lowerSeeds.get('id') ?? '1';
    }
    substitutedParams[name] = val;
    return encodeURIComponent(val);
  });
  const normalized = ('/' + replaced).replace(/\/+/g, '/');
  const concretePath = normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  return {concretePath: concretePath.slice(0, 240), substitutedParams};
}

/** Compare an expected registered route pattern (e.g. `/product/:productId`) against a runtime route (`/product/:id`). */
export function routePatternMatches(expectedPattern: string, observedRoute: string): boolean {
  const norm = (p: string) => p.split('?', 1)[0].replace(/\/+/g, '/').replace(/\/$/, '') || '/';
  const rawExp = expectedPattern.split('?', 1)[0].replace(/\/+/g, '/');
  const normObs = norm(observedRoute);
  if (rawExp.endsWith('*')) {
    const prefix = norm(rawExp.slice(0, -1));
    return normObs === prefix || normObs.startsWith(prefix === '/' ? '/' : prefix + '/');
  }
  const eSegs = norm(rawExp).split('/');
  const oSegs = normObs.split('/');
  if (eSegs.length !== oSegs.length) return false;
  for (let i = 0; i < eSegs.length; i++) {
    if (eSegs[i] === oSegs[i]) continue;
    if (eSegs[i].startsWith(':') || oSegs[i].startsWith(':')) continue;
    return false;
  }
  return true;
}

/** Honest classification of a single catalog route sweep attempt. */
export function classifyCatalogRoute(opts: {
  pattern: string;
  navigated: boolean;
  navError?: string;
  landedRoute: string;
  newFlutterErrors: number;
  newErrorSamples: string[];
}): {status: 'clean' | 'error' | 'redirected' | 'requires-extra'; reason: string} {
  const extraHint = /state\.extra|GoRouterState\.extra|type 'Null' is not a subtype of type .* in type cast|Null check operator used on a null value|required argument|missing extra/i;
  if (!opts.navigated) {
    if (extraHint.test(opts.navError ?? '')) {
      return {status: 'requires-extra', reason: `Navigation requires GoRouter extra payload (${opts.navError})`};
    }
    return {status: 'error', reason: opts.navError || 'Programmatic bridge navigation failed'};
  }
  if (opts.newFlutterErrors > 0) {
    const joined = opts.newErrorSamples.join(' | ');
    if (extraHint.test(joined)) {
      return {status: 'requires-extra', reason: `Route builder requires GoRouter extra object: ${opts.newErrorSamples[0]?.slice(0, 140) ?? 'null cast'}`};
    }
    return {status: 'error', reason: `Route emitted ${opts.newFlutterErrors} Flutter error(s): ${opts.newErrorSamples[0]?.slice(0, 140) ?? 'runtime exception'}`};
  }
  const landed = normalizeRoute(opts.landedRoute);
  if (landed !== '/unknown' && !routePatternMatches(opts.pattern, landed)) {
    return {status: 'redirected', reason: `Redirected from ${opts.pattern} to ${landed}`};
  }
  return {status: 'clean', reason: `Rendered ${opts.pattern} with 0 new Flutter errors`};
}

function boxValid(box: Bounds, screen: ScreenSize): boolean {
  const w = box.right - box.left;
  const h = box.bottom - box.top;
  if (w < 6 || h < 6) return false;
  const cx = (box.left + box.right) / 2;
  const cy = (box.top + box.bottom) / 2;
  const minY = screen.statusBarPx ?? Math.max(32, Math.round(screen.height * 0.03));
  const maxY = screen.height - 6;
  return cx >= 4 && cx <= screen.width - 4 && cy >= minY && cy <= maxY;
}

/** Extract safe, actionable controls from a FlutterBridge semantics snapshot, excluding IME-occluded nodes. */
export function extractBridgeActions(snapshot: BridgeSnapshot, screen: ScreenSize, denyRegex: RegExp, imeFrame?: Bounds): {
  actions: ExploreAction[];
  smallTouchTargets: SmallTouchTargetFinding[];
  unlabeledInteractive: number;
  unlabeledButtons: UnlabeledInteractiveFinding[];
  doubledLabels: DoubledLabelFinding[];
  occludedByImeCount: number;
} {
  const dpr = snapshot.devicePixelRatio > 0 ? snapshot.devicePixelRatio : 2;
  const actions: ExploreAction[] = [];
  const smallTouchTargets: SmallTouchTargetFinding[] = [];
  const unlabeledButtons: UnlabeledInteractiveFinding[] = [];
  const doubledLabels: DoubledLabelFinding[] = [];
  const seenDoubled = new Set<string>();
  let unlabeledInteractive = 0;
  let occludedByImeCount = 0;
  const seenKeys = new Map<string, number>();
  const labelCounts = new Map<string, number>();

  const interactiveNodes = (snapshot.nodes ?? []).filter((n: BridgeNode) => n.enabled && (n.textField || n.button || n.tap));
  for (const n of interactiveNodes) {
    const label = cleanLabel(n.label || n.hint || n.identifier || '');
    if (label) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }

  for (const n of interactiveNodes) {
    const [left, top, right, bottom] = n.rect;
    const box: Bounds = {left, top, right, bottom};
    if (!boxValid(box, screen)) continue;
    if (imeFrame && boxIntersects(box, imeFrame)) {
      occludedByImeCount++;
      continue;
    }
    const rawLabel = n.label || '';
    const label = cleanLabel(rawLabel);
    const hint = cleanLabel(n.hint || '');
    const identifier = cleanLabel(n.identifier || '');
    const display = label || hint || identifier;
    if (controlDenied(denyRegex, [n.label, n.hint, n.identifier])) continue;

    const kind: ExploreActionKind = n.textField ? 'textField' : n.button ? 'button' : 'tap';
    // For text fields, tap left-of-center so suffix icons (clear / show-password) on the right edge are never hit.
    const cx = n.textField ? Math.round(left + (right - left) * 0.35) : Math.round((left + right) / 2);
    const cy = Math.round((top + bottom) / 2);
    // Avoid overlapping duplicate centers from nested semantics wrappers BEFORE recording accessibility findings.
    if (actions.some(a => a.kind === kind && Math.abs(a.center[0] - cx) <= 10 && Math.abs(a.center[1] - cy) <= 10)) continue;

    if (rawLabel) {
      const repeated = detectDoubledSemanticsLabel(rawLabel);
      if (repeated && !seenDoubled.has(label.toLowerCase())) {
        seenDoubled.add(label.toLowerCase());
        doubledLabels.push({
          label,
          repeatedToken: repeated,
          center: [cx, cy],
        });
      }
    }

    const widthDp = Number(((right - left) / dpr).toFixed(1));
    const heightDp = Number(((bottom - top) / dpr).toFixed(1));
    // D-42: within 2 dp of 48 dp is measurement noise, not a small target.
    if (widthDp < 46 || heightDp < 46) {
      if (display) smallTouchTargets.push({label: display.slice(0, 60), widthDp, heightDp, center: [cx, cy]});
    }
    if (!display) {
      unlabeledInteractive++;
      unlabeledButtons.push({kind, center: [cx, cy], box, widthDp, heightDp});
    }

    const baseKey = `${kind}:${normalizeTextForHash(display || `pos_${Math.round(cx / 40)}_${Math.round(cy / 40)}`)}`;
    const dup = seenKeys.get(baseKey) ?? 0;
    seenKeys.set(baseKey, dup + 1);
    const controlKey = dup === 0 ? baseKey : `${baseKey}#${dup}`;

    let selector: ExploreAction['selector'];
    if (n.textField && interactiveNodes.filter(x => x.textField).length === 1) {
      selector = {className: 'android.widget.EditText'};
    } else if (label && label.length <= 100 && !label.includes('${') && !/[\x00-\x1f\x7f]/.test(label) && labelCounts.get(label) === 1) {
      selector = label;
    } else if (hint && hint.length <= 100 && !hint.includes('${') && !/[\x00-\x1f\x7f]/.test(hint) && labelCounts.get(hint) === 1) {
      selector = hint;
    }

    actions.push({
      id: `a${actions.length}_${sha12(`${controlKey}:${cx}:${cy}`).slice(0, 6)}`,
      controlKey,
      kind,
      label: display || `${kind}@(${cx},${cy})`,
      hint,
      identifier,
      value: n.obscured ? undefined : n.value,
      obscured: n.obscured,
      focused: n.focused,
      enabled: n.enabled,
      box,
      center: [cx, cy],
      selector,
      logicalSize: {width: widthDp, height: heightDp},
      ...(display ? {} : {unlabeled: true as const}),
    });
    if (actions.length >= 60) break;
  }
  return {
    actions,
    smallTouchTargets: smallTouchTargets.slice(0, 30),
    unlabeledInteractive,
    unlabeledButtons: unlabeledButtons.slice(0, 30),
    doubledLabels: doubledLabels.slice(0, 30),
    occludedByImeCount,
  };
}

/** Fallback action extraction from Android UIAutomator XML nodes when FlutterBridge is unavailable. */
export function extractPlatformActions(platformNodes: PlatformNode[], screen: ScreenSize, denyRegex: RegExp, imeFrame?: Bounds): ExploreAction[] {
  const actions: ExploreAction[] = [];
  const seenKeys = new Map<string, number>();
  const labelCounts = new Map<string, number>();
  for (const n of platformNodes) {
    const label = cleanLabel(n.labels[0] ?? '');
    if (label) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }
  for (const n of platformNodes) {
    if (!boxValid(n.box, screen)) continue;
    if (imeFrame && boxIntersects(n.box, imeFrame)) continue;
    const label = cleanLabel(n.labels[0] ?? '');
    const isField = n.className === 'android.widget.EditText';
    const isBtn = n.className === 'android.widget.Button' || n.className === 'android.widget.CheckBox';
    if (!isField && !isBtn && !label) continue;
    if (controlDenied(denyRegex, [...n.labels, resourceIdName(n.id)])) continue;
    const cx = Math.round((n.box.left + n.box.right) / 2);
    const cy = Math.round((n.box.top + n.box.bottom) / 2);
    const kind: ExploreActionKind = isField ? 'textField' : isBtn ? 'button' : 'tap';
    if (actions.some(a => Math.abs(a.center[0] - cx) <= 10 && Math.abs(a.center[1] - cy) <= 10)) continue;
    const baseKey = `${kind}:${normalizeTextForHash(label || n.id || `pos_${Math.round(cx / 40)}_${Math.round(cy / 40)}`)}`;
    const dup = seenKeys.get(baseKey) ?? 0;
    seenKeys.set(baseKey, dup + 1);
    const controlKey = dup === 0 ? baseKey : `${baseKey}#${dup}`;
    const selector: ExploreAction['selector'] = isField ? {className: 'android.widget.EditText'}
      : label && labelCounts.get(label) === 1 && !label.includes('${') ? label
        : n.id ? {id: n.id} : undefined;
    actions.push({
      id: `p${actions.length}_${sha12(`${controlKey}:${cx}:${cy}`).slice(0, 6)}`,
      controlKey,
      kind,
      label: label || n.id || `${kind}@(${cx},${cy})`,
      hint: cleanLabel(n.labels[1] ?? ''),
      identifier: n.id ?? '',
      obscured: false,
      focused: n.focused,
      enabled: true,
      box: n.box,
      center: [cx, cy],
      selector,
      ...(label || n.id ? {} : {unlabeled: true as const}),
    });
    if (actions.length >= 60) break;
  }
  return actions;
}

/** Deterministic synthetic text suggestion for rule-based exploration based on field label/hint. */
export function ruleTextForField(action: ExploreAction, opts: {email?: string; password?: string; phone?: string; sampleInputs?: string[]; step: number}): {text: string; isSecret?: boolean} {
  const hint = `${action.label} ${action.hint} ${action.identifier}`.toLowerCase();
  if (action.obscured || /password|passcode/i.test(hint)) {
    return opts.password ? {text: opts.password, isSecret: true} : {text: 'TestPass!2026', isSecret: false};
  }
  if (/email|user\s*id/i.test(hint)) {
    return opts.email ? {text: opts.email, isSecret: true} : {text: 'ta-explore@testingagent.invalid'};
  }
  if (/phone|mobile|contact/i.test(hint)) {
    return opts.phone ? {text: opts.phone, isSecret: true} : {text: '5550100001'};
  }
  if (/otp|code|pin|invite/i.test(hint)) {
    return {text: '123456'};
  }
  if (/search|find|query/i.test(hint)) {
    const samples = opts.sampleInputs?.length ? opts.sampleInputs : ['test'];
    return {text: samples[opts.step % samples.length]};
  }
  if (/age/i.test(hint)) return {text: '25'};
  if (/name/i.test(hint)) return {text: 'TA Explorer'};
  const samples = opts.sampleInputs?.length ? opts.sampleInputs : ['TA-Check'];
  return {text: samples[opts.step % samples.length]};
}

/** Minimum rule steps between two stall relaunches (the value `explore-ios.ts` used). */
export const RELAUNCH_COOLDOWN_STEPS = 12;

/** Rule-policy role of a control: the class `actionPriority` ranks by (without the tried-on-route penalty). */
export type ActionRole = 'field' | 'nav' | 'cta' | 'button' | 'tap' | 'other';
const ROLE_PRIORITY: Record<ActionRole, number> = {field: 10, nav: 15, cta: 20, button: 30, tap: 40, other: 50};

export function actionRole(a: Pick<ExploreAction, 'kind' | 'value' | 'center' | 'label'>, screenHeight: number): ActionRole {
  // Unfilled text fields and clear navigation/CTA buttons come first; bottom nav tabs are high-value for breadth.
  if (a.kind === 'textField' && !a.value) return 'field';
  if (a.center[1] > screenHeight * 0.85) return 'nav'; // bottom navigation tabs
  if (/skip|next|continue|apply|sign in|login|shop|store|cart|checkout|vip|search|profile|explore|home|chat|message|order|wallet|reel/i.test(a.label)) return 'cta';
  if (a.kind === 'button') return 'button';
  if (a.kind === 'tap') return 'tap';
  return 'other';
}

/** Priority score for rule-based action selection (lower is higher priority). */
export function actionPriority(a: ExploreAction, screenHeight: number, triedOnRoute: Set<string>): number {
  return (triedOnRoute.has(a.controlKey) ? 100 : 0) + ROLE_PRIORITY[actionRole(a, screenHeight)];
}

/**
 * Directed abstract screen-transition graph shared by Rule-based, fast-check, and AI-assisted arms.
 * Tracks visited abstract states, TA_ROUTE coverage, per-state & per-route tried controls,
 * stall streaks, dead-control candidates, and BFS frontier distance.
 */
/** True for a route template with a parameter segment (`/post/:postId`, `/user/:id`). */
export function isParameterizedRoute(route: string): boolean {
  return /\/:[^/]+/.test(normalizeRoute(route));
}

/** Recognizable per-item labels can share a slot across instances of the same template. */
function contentRole(a: ExploreAction): 'author' | 'tag' | 'content' | undefined {
  if (a.identifier || (a.kind !== 'button' && a.kind !== 'tap')) return undefined;
  if (/^(?:author\s+@?|@)[\p{L}\p{N}_.-]+$/iu.test(a.label)) return 'author';
  if (/^#[\p{L}\p{N}_-]+$/u.test(a.label)) return 'tag';
  if (/^story\s+\S+\s+\S+/i.test(a.label) || (a.label.length > 52 && isDynamicContentLabel(a.label))) return 'content';
  return undefined;
}

/** Keep stable controls and simultaneously visible controls in a crowded cell distinct. */
function controlSlots(actions: ExploreAction[]): Record<string, string> {
  const counts = new Map<string, number>();
  const slots = actions.map(a => {
    const role = contentRole(a);
    if (!role) return undefined;
    const slot = `${CONTROL_SLOT_PREFIX}${role}:${a.kind}@${Math.round(a.center[0] / 200)},${Math.round(a.center[1] / 120)}`;
    counts.set(slot, (counts.get(slot) ?? 0) + 1);
    return slot;
  });
  return Object.fromEntries(actions.map((a, i) => {
    const slot = slots[i];
    return [a.controlKey, slot && counts.get(slot) === 1 ? slot : `${CONTROL_SLOT_PREFIX}key:${sha12(a.controlKey)}`];
  }));
}

export class ScreenGraph {
  /**
   * Template saturation (every profile but the frozen `m9-baseline`): reuse exact control keys across instances of a
   * parameterized route. Also reuse slots for recognizable per-item labels so the rule walker and BFS can leave
   * repeating content for other frontier, such as untried tabs on the start screen (P2 1205 w10+L2L3).
   */
  constructor(readonly opts: {
    templateSaturation?: boolean;
    deprioritize?: (route: string, key: string, slot?: string) => boolean;
    preferredHop?: (route: string, keys: readonly string[], reached: ReadonlySet<string>) => string | undefined;
  } = {}) {}

  readonly routeTriedSlots = new Map<string, Set<string>>();

  readonly states = new Map<string, GraphNode>();
  readonly edges: GraphEdge[] = [];
  readonly routes = new Set<string>();
  readonly routeTried = new Map<string, Set<string>>();
  readonly provenLiveControls = new Set<string>();
  readonly deadCandidates = new Map<string, {route: string; stateId: string; controlKey: string; label: string; tapCount: number; step: number}>();
  stepsSinceNewState = 0;
  stepsSinceNewRoute = 0;
  /** Step of the last stall relaunch the rule policy issued (cooldown, as `explore-ios.ts` did on its own). */
  lastRelaunchStep = -Infinity;

  observe(route: string, stateId: string, actions: ExploreAction[], imeShown: boolean, step: number): {isNewState: boolean; isNewRoute: boolean; node: GraphNode} {
    const normRoute = normalizeRoute(route);
    const isNewRoute = !this.routes.has(normRoute);
    this.routes.add(normRoute);
    if (isNewRoute) this.stepsSinceNewRoute = 0;
    else this.stepsSinceNewRoute++;

    let node = this.states.get(stateId);
    const isNewState = !node;
    if (!node) {
      node = {
        stateId,
        route: normRoute,
        firstSeenStep: step,
        visits: 1,
        imeShown,
        actionKeys: actions.map(a => a.controlKey),
        visibleActionKeys: actions.map(a => a.controlKey),
        triedActionKeys: new Set<string>(),
        scrolledDown: false,
        sampleLabels: actions.slice(0, 12).map(a => a.label),
      };
      this.states.set(stateId, node);
      this.stepsSinceNewState = 0;
    } else {
      node.visits++;
      node.actionKeys = [...new Set([...node.actionKeys, ...actions.map(a => a.controlKey)])];
      node.visibleActionKeys = actions.map(a => a.controlKey);
      this.stepsSinceNewState++;
    }
    if (this.opts.templateSaturation && isParameterizedRoute(normRoute)) node.slots = {...node.slots, ...controlSlots(actions)};
    if (!this.routeTried.has(normRoute)) this.routeTried.set(normRoute, new Set());
    return {isNewState, isNewRoute, node};
  }

  recordTransition(fromState: string, toState: string, fromRoute: string, actionKey: string, label: string, kind: ExploreStepAction['kind'], changed: boolean, step: number) {
    const normRoute = normalizeRoute(fromRoute);
    this.states.get(fromState)?.triedActionKeys.add(actionKey);
    this.routeTried.get(normRoute)?.add(actionKey);
    const slot = this.states.get(fromState)?.slots?.[actionKey];
    if (this.opts.templateSaturation && slot) {
      if (!this.routeTriedSlots.has(normRoute)) this.routeTriedSlots.set(normRoute, new Set());
      this.routeTriedSlots.get(normRoute)!.add(slot);
    }
    const existing = this.edges.find(e => e.fromState === fromState && e.toState === toState && e.actionKey === actionKey);
    if (existing) existing.count++;
    else this.edges.push({fromState, toState, actionKey, label, kind, count: 1, changed});

    if (kind === 'tap' && actionKey.startsWith('button:') && !/^(?:button|tap)@\(/.test(label)) {
      const deadKey = `${normRoute}\u0000${actionKey}`;
      if (changed) {
        this.provenLiveControls.add(deadKey);
        this.deadCandidates.delete(deadKey);
      } else {
        const prev = this.deadCandidates.get(deadKey);
        this.deadCandidates.set(deadKey, {route: normRoute, stateId: fromState, controlKey: actionKey, label, tapCount: (prev?.tapCount ?? 0) + 1, step});
      }
    }
  }

  /** Controls tapped at least twice with zero route/state/IME/network change and never proven live on that route. */
  confirmedDeadControls() {
    return [...this.deadCandidates.entries()]
      .filter(([key, c]) => !this.provenLiveControls.has(key) && c.tapCount >= 2)
      .map(([, c]) => c);
  }

  /**
   * True when `key` is still untried frontier in `node`: not tried in this state and, with template saturation on a
   * parameterized route, neither its control key nor its slot was exercised on the template.
   */
  isUntried(node: GraphNode, key: string): boolean {
    return this.isUntriedThisRun(node, key) && !this.opts.deprioritize?.(node.route, key, node.slots?.[key]);
  }

  private isUntriedThisRun(node: GraphNode, key: string): boolean {
    if (node.triedActionKeys.has(key)) return false;
    if (!this.opts.templateSaturation || !isParameterizedRoute(node.route)) return true;
    if (this.routeTried.get(node.route)?.has(key)) return false;
    const slot = node.slots?.[key];
    return !(slot && this.routeTriedSlots.get(node.route)?.has(slot));
  }

  /** True if any known state still has untried actions. */
  hasUnvisitedFrontier(): boolean {
    for (const node of this.states.values()) {
      if (node.actionKeys.some(k => this.isUntried(node, k))) return true;
    }
    return false;
  }

  /** BFS shortest hop count from `fromState` to a state that still has untried controls. */
  nextActionTowardFrontier(fromState: string): string | undefined {
    const queue: {state: string; firstActionKey?: string}[] = [{state: fromState}];
    const visited = new Set<string>([fromState]);
    while (queue.length) {
      const cur = queue.shift()!;
      const node = this.states.get(cur.state);
      if (cur.state !== fromState && node && (node.visibleActionKeys ?? node.actionKeys).some(k => this.isUntried(node, k))) {
        return cur.firstActionKey;
      }
      for (const edge of this.edges) {
        if (edge.fromState !== cur.state || visited.has(edge.toState)) continue;
        visited.add(edge.toState);
        queue.push({state: edge.toState, firstActionKey: cur.firstActionKey ?? edge.actionKey});
      }
    }
    return undefined;
  }

  /** Deterministic DroidBot/Ape action selection for the Rule-based arm (and fallback for AI arm). */
  pickRuleAction(opts: {
    stateId: string;
    route: string;
    actions: ExploreAction[];
    screenHeight: number;
    imeShown: boolean;
    step: number;
    creds?: {email?: string; password?: string; phone?: string};
    sampleInputs?: string[];
    seedLinks?: string[];
    triedLinks?: Set<string>;
  }): {action: ExploreStepAction; reason: string} {
    const node = this.states.get(opts.stateId);
    const routeDone = this.routeTried.get(normalizeRoute(opts.route)) ?? new Set<string>();
    const byPriority = (a: ExploreAction, b: ExploreAction) =>
      actionPriority(a, opts.screenHeight, routeDone) - actionPriority(b, opts.screenHeight, routeDone);
    const untriedHere = opts.actions.filter(a => !node || this.isUntried(node, a.controlKey)).sort(byPriority);

    if (opts.imeShown && (!untriedHere.length || untriedHere.every(a => a.kind === 'textField' && a.focused && Boolean(a.value)))) {
      return {action: {kind: 'hide-keyboard'}, reason: 'Rule frontier: dismiss keyboard to uncover controls'};
    }

    const preferredHop = this.opts.preferredHop?.(opts.route, untriedHere
      .filter(action => action.kind !== 'textField').map(action => action.controlKey), this.routes);
    const preferred = preferredHop && untriedHere.find(action => action.controlKey === preferredHop);
    if (preferred) {
      return {
        action: {kind: 'tap', actionId: preferred.id, label: preferred.label, center: preferred.center, selector: preferred.selector},
        reason: 'Memory target: follow a known path to an unfinished route',
      };
    }

    if (untriedHere.length) {
      const chosen = untriedHere[0];
      if (chosen.kind === 'textField') {
        const value = ruleTextForField(chosen, {...opts.creds, sampleInputs: opts.sampleInputs, step: opts.step});
        return {
          action: {kind: 'type', actionId: chosen.id, label: chosen.label, center: chosen.center, text: value.text, isSecret: value.isSecret, selector: chosen.selector},
          reason: `Rule frontier: fill untried text field "${chosen.label}"`,
        };
      }
      return {
        action: {kind: 'tap', actionId: chosen.id, label: chosen.label, center: chosen.center, selector: chosen.selector},
        reason: `Rule frontier: tap untried ${chosen.kind} "${chosen.label}"`,
      };
    }

    if (opts.imeShown) {
      return {action: {kind: 'hide-keyboard'}, reason: 'Rule frontier: dismiss keyboard to uncover controls'};
    }

    if (node && !node.scrolledDown && !this.opts.deprioritize?.(node.route, `scan:${node.stateId}`)) {
      node.scrolledDown = true;
      return {action: {kind: 'scroll', direction: 'DOWN'}, reason: 'Rule frontier: scroll down to reveal new controls'};
    }

    // Try navigating via BFS to another state that still has untried frontier controls.
    const hopKey = this.nextActionTowardFrontier(opts.stateId);
    if (hopKey) {
      const hopAction = opts.actions.find(a => a.controlKey === hopKey);
      if (hopAction && hopAction.kind !== 'textField') {
        return {
          action: {kind: 'tap', actionId: hopAction.id, label: hopAction.label, center: hopAction.center, selector: hopAction.selector},
          reason: `Rule BFS: move toward unvisited frontier via "${hopAction.label}"`,
        };
      }
    }

    // Try an untried declared deep link if available and stuck.
    const nextLink = (opts.seedLinks ?? []).find(link => !opts.triedLinks?.has(link));
    if (nextLink && this.stepsSinceNewState >= 4) {
      opts.triedLinks?.add(nextLink);
      return {action: {kind: 'open-link', url: nextLink}, reason: `Rule seed link: open ${nextLink}`};
    }

    if (node && this.opts.deprioritize && !this.hasUnvisitedFrontier()) {
      const fallback = opts.actions.filter(a => this.isUntriedThisRun(node, a.controlKey)).sort(byPriority)[0];
      if (fallback) {
        if (fallback.kind === 'textField') {
          const value = ruleTextForField(fallback, {...opts.creds, sampleInputs: opts.sampleInputs, step: opts.step});
          return {action: {kind: 'type', actionId: fallback.id, label: fallback.label, center: fallback.center,
            text: value.text, isSecret: value.isSecret, selector: fallback.selector}, reason: 'Memory fallback: revisit a tried field'};
        }
        return {action: {kind: 'tap', actionId: fallback.id, label: fallback.label, center: fallback.center, selector: fallback.selector},
          reason: 'Memory fallback: revisit a tried control'};
      }
    }

    // Backtrack up navigation stack (avoid endless back loops by falling back to relaunch if deeply stuck).
    // A stall relaunch resets the stall count and starts a cooldown, so a relaunch that does not help cannot repeat
    // every step (P3 1204: 44-91 back-to-back relaunches per slot). While cooling down, the last-resort moves (back,
    // relaunch) become a scroll up, as on iOS: Back on the start screen right after a restart only leaves the app or
    // trips the no-navigation-trap invariant (a false signal).
    if (opts.step - this.lastRelaunchStep < RELAUNCH_COOLDOWN_STEPS) {
      return {action: {kind: 'scroll', direction: 'UP'}, reason: 'Rule recovery: relaunch cooling down; scroll up'};
    }
    if (this.stepsSinceNewState >= 8) {
      this.lastRelaunchStep = opts.step;
      this.stepsSinceNewState = 0;
      return {action: {kind: 'relaunch'}, reason: 'Rule recovery: relaunch app after extended stall'};
    }
    return {action: {kind: 'back', count: 1}, reason: 'Rule backtrack: return to previous screen'};
  }

  /** Compact serialization for artifacts, statechart rendering, and AI context. */
  summary() {
    return {
      uniqueStates: this.states.size,
      uniqueRoutes: this.routes.size,
      routes: [...this.routes],
      edges: this.edges.length,
      transitions: this.edges.slice(0, 400),
      deadControls: this.confirmedDeadControls().slice(0, 100),
      nodes: [...this.states.values()].map(n => ({
        stateId: n.stateId,
        route: n.route,
        visits: n.visits,
        firstSeenStep: n.firstSeenStep,
        totalActions: n.actionKeys.length,
        triedActions: n.triedActionKeys.size,
        screenshotRef: n.screenshotRef,
        sampleLabels: n.sampleLabels.slice(0, 8),
      })),
    };
  }
}

const yamlQuote = (s: string) => JSON.stringify(s);

/**
 * Minimize a captured action trace leading up to `targetIndex` by removing redundant no-op steps
 * and loops that returned to an earlier abstract state (prefix + cycle elimination).
 */
export function minimizeTrace(trace: ExploreStepRecord[], targetIndex = trace.length - 1): ExploreStepRecord[] {
  const slice = trace.slice(0, Math.min(trace.length, targetIndex + 1));
  // Drop intermediate no-op steps (except the final step, which may be the failing action itself).
  const kept: ExploreStepRecord[] = [];
  for (let i = 0; i < slice.length; i++) {
    const rec = slice[i];
    const isLast = i === slice.length - 1;
    if (!isLast && !rec.changed && rec.action.kind !== 'type' && rec.source !== 'bootstrap') continue;
    // Eliminate cycles: if we already stood in `rec.toState` earlier, splice out the detour.
    if (!isLast && rec.source !== 'bootstrap') {
      const earlierIdx = kept.findIndex(k => k.fromState === rec.toState && k.source !== 'bootstrap');
      if (earlierIdx >= 0) {
        kept.splice(earlierIdx);
        continue;
      }
    }
    kept.push(rec);
  }
  return kept;
}

/**
 * Compile a concrete exploration trace into a deterministic Maestro-subset YAML file that
 * `compileFlow()` accepts (0 LLM calls). Returns `undefined` if no replayable steps survive
 * (e.g. if every step required secret credentials or lacked a stable selector).
 */
export function compileReplayYaml(opts: {
  pkg: string;
  name: string;
  trace: ExploreStepRecord[];
  clearState?: boolean;
  permissions?: Record<string, 'allow' | 'deny'>;
  links?: {schemes: string[]; hosts: string[]};
  stableOnly?: boolean;
}): {yaml: string; stepsCount: number; skippedSteps: number; valid: boolean} | undefined {
  const commands: string[] = [];
  if (opts.clearState || (opts.permissions && Object.keys(opts.permissions).length)) {
    commands.push('- launchApp:');
    if (opts.clearState) commands.push('    clearState: true');
    if (opts.permissions && Object.keys(opts.permissions).length) {
      commands.push('    permissions:');
      for (const [k, v] of Object.entries(opts.permissions)) commands.push(`      ${k}: ${v}`);
    }
  } else {
    commands.push('- launchApp');
  }

  let skippedSteps = 0;
  let replayableActions = 0;

  const isUnstableSelector = (sel: ExploreAction['selector']) => {
    if (!opts.stableOnly || !sel) return false;
    const text = typeof sel === 'string' ? sel : sel.text;
    return Boolean(text && isDynamicContentLabel(text));
  };

  for (const rec of opts.trace) {
    if (commands.length >= 75) break;
    const a = rec.action;
    if (a.kind === 'tap' || a.kind === 'double-tap') {
      if (!a.selector || isUnstableSelector(a.selector)) {
        skippedSteps++;
        // If an unselectable/dynamic step changed screen state, later steps would run against the wrong screen: stop prefix here.
        if (rec.changed) break;
        continue;
      }
      const pushTap = () => {
        if (typeof a.selector === 'string') commands.push(`- tapOn: ${yamlQuote(a.selector)}`);
        else {
          commands.push('- tapOn:');
          if (a.selector!.text) commands.push(`    text: ${yamlQuote(a.selector!.text)}`);
          if (a.selector!.id) commands.push(`    id: ${yamlQuote(a.selector!.id)}`);
          if (a.selector!.className) commands.push(`    className: ${yamlQuote(a.selector!.className)}`);
        }
      };
      pushTap();
      if (a.kind === 'double-tap') pushTap();
      replayableActions++;
    } else if (a.kind === 'type') {
      // Never embed real account passwords/secrets into generated YAML replays.
      if (a.isSecret || !a.selector || isUnstableSelector(a.selector) || !a.text || a.text.includes('${') || /[\x00-\x1f\x7f]/.test(a.text)) {
        skippedSteps++;
        if (rec.changed) break;
        continue;
      }
      if (typeof a.selector === 'string') commands.push(`- tapOn: ${yamlQuote(a.selector)}`);
      else {
        commands.push('- tapOn:');
        if (a.selector.text) commands.push(`    text: ${yamlQuote(a.selector.text)}`);
        if (a.selector.id) commands.push(`    id: ${yamlQuote(a.selector.id)}`);
        if (a.selector.className) commands.push(`    className: ${yamlQuote(a.selector.className)}`);
      }
      commands.push(`- inputText: ${yamlQuote(a.text)}`);
      replayableActions++;
    } else if (a.kind === 'scroll') {
      commands.push(`- scroll: ${a.direction}`);
      replayableActions++;
    } else if (a.kind === 'swipe') {
      commands.push(`- scroll: ${a.direction === 'LEFT' ? 'DOWN' : 'UP'}`);
      skippedSteps++;
    } else if (a.kind === 'pull-to-refresh') {
      commands.push('- scroll: UP');
      replayableActions++;
    } else if (a.kind === 'ime-submit') {
      commands.push('- pressKey: ENTER');
      replayableActions++;
    } else if (a.kind === 'long-press') {
      skippedSteps++;
      if (rec.changed) break;
    } else if (a.kind === 'back') {
      const n = Math.min(2, Math.max(1, a.count ?? 1));
      for (let i = 0; i < n; i++) commands.push('- pressKey: BACK');
      replayableActions++;
    } else if (a.kind === 'hide-keyboard') {
      commands.push('- hideKeyboard');
      replayableActions++;
    } else if (a.kind === 'open-link') {
      commands.push(`- openLink: ${yamlQuote(a.url)}`);
      replayableActions++;
    } else if (a.kind === 'relaunch') {
      commands.push('- launchApp');
      replayableActions++;
    }
  }

  if (replayableActions === 0) return undefined;
  const header = `appId: ${opts.pkg}\nname: ${yamlQuote(opts.name.slice(0, 120))}\n---\n`;
  const yaml = header + commands.join('\n') + '\n';
  let valid = false;
  try {
    compileFlow(yaml, opts.pkg, {clearState: opts.clearState, links: opts.links});
    valid = true;
  } catch {
    valid = false;
  }
  return {yaml, stepsCount: replayableActions, skippedSteps, valid};
}

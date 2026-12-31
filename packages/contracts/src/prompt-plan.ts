/**
 * D-42 item 2 — the dashboard prompt bar plans a real run from plain words (pure; no I/O, no model).
 *
 * `planPrompt` maps a request such as "Test the calling feature, messaging feature between two users using mac-mini 2
 * emulators" to {engine, project, environment, platform, device count, accounts (roles), feature areas, duration}.
 * Deterministic rules only: a configured model may later refine a plan, but a plan never depends on one.
 * `chooseDevices` picks the devices (D-42 item 4): a connected, granted physical device first; otherwise the Mac's own
 * emulators (Android) or simulators (iOS). A run never fails only because no physical device is present; when it cannot
 * start, the answer says exactly why and what would fix it.
 */
import {isAllowlistedPackage} from './android.ts';
import {isTestAccountRef} from './policy.ts';
import {testAccountUsername} from './peer-guard.ts';

export const PROMPT_RUN_MAX_DEVICES = 4;
export const PROMPT_RUN_MAX_MINUTES = 30;
export const PROMPT_RUN_MIN_MINUTES = 2;
export const PROMPT_RUN_MINUTES = {low: 8, medium: 15, high: 25} as const;
/** D-38: staging is tested with the `prod_phase1` build; `stg` is the fallback. */
export const STAGING_FLAVOR_PREFERENCE = ['prod_phase1', 'stg'] as const;
/** A device row's heartbeat freshness window (the worker reports every 15 s; the dashboard's 90 s rule, PR #136). */
export const DEVICE_FRESH_MS = 90_000;

export type PromptPlatform = 'web' | 'android' | 'ios';
export type PromptEffort = keyof typeof PROMPT_RUN_MINUTES;
export type PromptArea = {id: string; name: string; goal: string; score: number};
export type PromptPlan = {
  text: string;
  project: string;
  platform: PromptPlatform;
  engine: 'web' | 'mobile-explore';
  environment: string;
  environmentKind: string | null;
  targetId: string | null;
  packageName: string | null;
  flavor: string | null;
  deviceCount: number;
  /** Explicit device words in the prompt (`emulator`, `physical`); `any` = physical first, then the host's own virtual devices. */
  devicePreference: 'any' | 'emulator' | 'physical';
  /** The prompt named the Mac (mac-lab): its devices are preferred. */
  host: 'mac' | null;
  /** Account roles, one per device (two users -> two different test accounts). */
  roles: string[];
  /** Two or more users who message / call each other: each job is told its peer (D-42 item 7). */
  peerMessaging: boolean;
  /** role -> test username, when the environment's accounts follow the staging test-account convention. */
  usernames: Record<string, string>;
  areas: PromptArea[];
  maxMinutes: number;
  strategy: 'rule' | 'ai';
  /** Why each choice was made, in plain words (shown before the run starts). */
  reasons: string[];
  warnings: string[];
  /** D-43: the product feature catalogue's part (`applyFeatureKnowledge`); absent without a catalogue. */
  features?: {matched: number; inScope: number; inactive: number};
};

type Manifest = {name?: string; config?: any} | any;

const STOP = new Set(['test', 'testing', 'tests', 'check', 'checking', 'feature', 'features', 'user', 'users', 'between', 'two', 'three', 'four', 'one',
  'using', 'use', 'with', 'on', 'in', 'of', 'the', 'a', 'an', 'and', 'or', 'for', 'to', 'from', 'my', 'our', 'please', 'app', 'apps', 'mobile', 'mac', 'mini',
  'emulator', 'emulators', 'simulator', 'simulators', 'device', 'devices', 'phone', 'phones', 'android', 'ios', 'iphone', 'ipad', 'explore', 'find', 'bug', 'bugs',
  'run', 'start', 'each', 'other', 'account', 'accounts', 'people', 'person', 'staging', 'local', 'server', 'live', 'real', 'physical', 'minute', 'minutes', 'hour',
  'hours', 'min', 'flow', 'area', 'areas', 'screen', 'screens', 'all', 'some', 'it', 'is', 'are', 'be', 'that', 'this', 'how', 'what', 'works', 'work', 'qa', 'clone',
  'build', 'apk', 'avd', 'tablet', 'web', 'website', 'browser', 'page', 'about', 'like', 'human', 'tester', 'as', 'at', 'by', 'into', 'via', 'see', 'whether', 'if']);
/** A few plain synonyms, applied before stemming. */
const SYNONYM: Record<string, string> = {dm: 'message', dms: 'message', texting: 'message', text: 'message', calls: 'call', ringing: 'call', voip: 'call', inbox: 'chat',
  shop: 'ecom', shopping: 'ecom', purchase: 'checkout', buy: 'checkout', payment: 'checkout', reels: 'reel', stream: 'live', streaming: 'live', login: 'sign', signin: 'sign'};
const NUMBER: Record<string, number> = {one: 1, two: 2, three: 3, four: 4, both: 2, pair: 2};

/** A tiny stemmer: enough to meet "calling"/"calls"/"call" and "messaging"/"messages"/"message" in the middle. */
export function stem(word: string): string {
  let w = word.toLowerCase().replace(/[^a-z0-9]/g, '');
  w = SYNONYM[w] ?? w;
  if (w.length > 4) w = w.replace(/(?:ings|ing|es|ed|s)$/, '');
  if (w.length > 3) w = w.replace(/e$/, '');
  return w;
}
const words = (s: string) => String(s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Content words of a prompt (plumbing words left out), unstemmed. */
export function contentWords(text: string): string[] {
  return [...new Set(words(text).filter(w => w.length >= 2 && !STOP.has(w) && !/^\d+$/.test(w)))];
}

/** Content stems of a prompt (plumbing words such as "test", "users", "emulators" left out). */
export function contentStems(text: string): string[] {
  return [...new Set(words(text).filter(w => w.length >= 2 && !STOP.has(w) && !/^\d+$/.test(w)).map(stem).filter(w => w.length >= 2))];
}

/** Feature areas the prompt names, best first. Web-only areas (every route under /admin or /superadmin) are left out for mobile. */
export function matchAreas(text: string, featureMap: any[], platform: PromptPlatform): PromptArea[] {
  const asked = contentStems(text);
  if (!asked.length) return [];
  const out: PromptArea[] = [];
  (Array.isArray(featureMap) ? featureMap : []).forEach((f: any, order: number) => {
    const routes: string[] = Array.isArray(f?.routes) ? f.routes : [];
    if (platform !== 'web' && routes.length && routes.every(r => /^\/(?:superadmin|admin)\b/.test(r))) return;
    const vocab = new Set([...words(f?.id), ...words(f?.name), ...words(f?.summary), ...routes.flatMap(words)].map(stem));
    const score = asked.filter(s => vocab.has(s)).length;
    if (score > 0) out.push({id: String(f.id), name: String(f.name ?? f.id), goal: `Explore the ${f.name ?? f.id}: ${f.summary ?? ''}`.trim().slice(0, 240), score: score * 100 - order});
  });
  return out.sort((a, b) => b.score - a.score);
}

const has = (re: RegExp, s: string) => re.test(s);

/** Number of devices and of users the prompt asks for ("2 emulators", "two users", "between two people"). */
export function countsFromText(text: string): {devices: number; users: number} {
  const t = text.toLowerCase();
  let devices = 0, users = 0;
  for (const m of t.matchAll(/\b(\d+|one|two|three|four|both|pair)\s+(?:of\s+)?(?:[a-z-]+\s+){0,2}?(emulators?|devices?|phones?|simulators?|avds?|users?|accounts?|people|persons|testers?)\b/g)) {
    const n = /^\d+$/.test(m[1]!) ? Number(m[1]) : NUMBER[m[1]!] ?? 0;
    if (/user|account|people|person|tester/.test(m[2]!)) users = Math.max(users, n); else devices = Math.max(devices, n);
  }
  if (!users && /\b(?:each other|one another|between (?:the )?users|user ?1\b.*\buser ?2\b|both users)\b/.test(t)) users = 2;
  return {devices, users};
}

/** Minutes the prompt asks for ("for 20 minutes", "1 hour"), clamped to one 30-minute slot; else the effort default. */
export function minutesFromText(text: string, effort: PromptEffort = 'medium'): number {
  const t = text.toLowerCase();
  const h = t.match(/\b(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hours?)\b/);
  const m = t.match(/\b(\d+)\s*(?:m|mins?|minutes?)\b/);
  const asked = m ? Number(m[1]) : h ? Number(h[1]) * 60 : PROMPT_RUN_MINUTES[effort];
  return Math.max(PROMPT_RUN_MIN_MINUTES, Math.min(PROMPT_RUN_MAX_MINUTES, Math.round(asked)));
}

/** Platform from words: iOS words, then Android/device words, then web words, then app/feature (mobile), else the hint. */
export function platformFromText(text: string, hint?: PromptPlatform, hasMobileTarget = true): {platform: PromptPlatform; reason: string} {
  const t = text.toLowerCase();
  if (has(/\b(?:ios|iphone|ipad|simulators?|xcode|testflight)\b/, t)) return {platform: 'ios', reason: 'the request names iOS'};
  if (has(/\b(?:android|apk|emulators?|avds?|phones?|devices?|tablets?|mac(?:[- ]?mini)?|mobile)\b/, t)) return {platform: 'android', reason: 'the request names a phone, emulator, device or the Mac'};
  if (has(/\b(?:web ?site|web ?page|browser|web app|web|admin portal|superadmin|url|chrome)\b/, t)) return {platform: 'web', reason: 'the request names the web app'};
  if (hasMobileTarget && has(/\b(?:apps?|features?)\b/, t)) return {platform: 'android', reason: 'the request is about an app feature (the mobile app)'};
  return {platform: hint ?? (hasMobileTarget ? 'android' : 'web'), reason: hint ? `the ${hint} tab is selected` : 'default for this project'};
}

/** Account roles for N users: the environment's test accounts named `user…` first (user1, user2 …), then the others. */
export function pickRoles(accounts: Record<string, unknown> | undefined, n: number, preferred?: string): string[] {
  const keys = Object.keys(accounts ?? {});
  const userish = (k: string) => /^user/i.test(k);
  const order = [...keys].sort((a, b) => Number(userish(b)) - Number(userish(a)) || a.localeCompare(b, 'en', {numeric: true}));
  const out = preferred && keys.includes(preferred) ? [preferred] : [];
  for (const k of order) if (out.length < n && !out.includes(k)) out.push(k);
  return out;
}

/** The plan for a prompt. `project` is the coordinator's project row (or a manifest: `{name, config}` or the manifest itself). */
export function planPrompt(text: string, project: Manifest, opts: {platformHint?: PromptPlatform; effort?: PromptEffort} = {}): PromptPlan {
  const cfg = project?.config ?? project ?? {};
  const name = String(project?.name ?? cfg.name ?? '');
  const t = String(text ?? '').trim();
  const lower = t.toLowerCase();
  const targets: any[] = Array.isArray(cfg.targets) ? cfg.targets : [];
  const envs: any[] = Array.isArray(cfg.environments) ? cfg.environments : [];
  const reasons: string[] = [], warnings: string[] = [];
  const flutter = targets.filter(x => x?.kind === 'flutter');
  // "On a phone" means the phone width of the website when the project has nothing but a website.
  const webOnly = !flutter.length && !cfg.packageName && targets.some(x => x?.kind === 'web');
  const asked = platformFromText(t, opts.platformHint, flutter.length > 0);
  const {platform, reason} = webOnly && asked.platform !== 'web'
    ? {platform: 'web' as const, reason: 'this project has a website and no mobile app; a request for a phone is checked at phone width'} : asked;
  reasons.push(`${platform === 'web' ? 'Web' : platform === 'ios' ? 'iOS' : 'Android'}: ${reason}`);
  const engine: PromptPlan['engine'] = platform === 'web' ? 'web' : 'mobile-explore';

  // Environment: named in the prompt, else (mobile) the staging-live lane when the project has a Flutter target for it.
  const envKind = (n: string) => envs.find(e => e?.name === n)?.kind ?? null;
  const kindTarget = platform === 'web' ? 'web' : 'flutter';
  const targetFor = (env: string) => targets.find(x => x?.kind === kindTarget && x?.environment === env);
  let environment: string | undefined;
  if (/\bqa[- ]?clone\b/.test(lower) && envKind('qa-clone')) environment = 'qa-clone';
  else if (/\blocal(?: stack)?\b/.test(lower) && envKind('local')) environment = 'local';
  else if (/\bstaging\b/.test(lower) && envKind('staging-live')) environment = 'staging-live';
  if (environment) reasons.push(`Environment ${environment}: named in the request`);
  else if (platform !== 'web' && envKind('staging-live') === 'staging' && targetFor('staging-live')) {
    environment = 'staging-live';
    reasons.push('Environment staging-live: the real app against the real staging server with test accounts (D-36, D-38)');
  } else {
    environment = (targets.find(x => x?.kind === kindTarget)?.environment as string | undefined) ?? 'local';
    reasons.push(`Environment ${environment}: where this project's ${kindTarget} target runs`);
  }
  const env = envs.find(e => e?.name === environment);
  const target = targetFor(environment) ?? null;
  if (!target) warnings.push(`This project has no ${kindTarget} target in ${environment}`);

  // App package (mobile): D-38 flavor order for staging, else the first allowlisted flavor.
  let flavor: string | null = null, packageName: string | null = null;
  if (engine === 'mobile-explore' && target) {
    const flavors: Record<string, {packageName?: string}> = target.flavors ?? {};
    const order = [...STAGING_FLAVOR_PREFERENCE.filter(f => env?.kind === 'staging' && flavors[f]), ...Object.keys(flavors)];
    flavor = order.find(f => isAllowlistedPackage(String(flavors[f]?.packageName ?? ''))) ?? null;
    packageName = flavor ? String(flavors[flavor]!.packageName) : isAllowlistedPackage(String(cfg.packageName ?? '')) ? cfg.packageName : null;
    if (flavor) reasons.push(`Build: the newest ${flavor} build (${packageName})${env?.kind === 'staging' && flavor === 'prod_phase1' ? ' (D-38)' : ''}`);
  }

  // Users, devices, accounts.
  const counts = countsFromText(t);
  const users = Math.max(1, counts.users);
  let deviceCount = Math.max(1, counts.devices, users);
  if (deviceCount > PROMPT_RUN_MAX_DEVICES) { warnings.push(`At most ${PROMPT_RUN_MAX_DEVICES} devices per run; using ${PROMPT_RUN_MAX_DEVICES}`); deviceCount = PROMPT_RUN_MAX_DEVICES; }
  const accounts: Record<string, unknown> = env?.accounts ?? {};
  const staging = env?.kind === 'staging';
  const usable = staging ? Object.fromEntries(Object.entries(accounts).filter(([, ref]) => isTestAccountRef(ref))) : accounts;
  const roles = engine === 'web' ? [] : pickRoles(usable, users > 1 ? deviceCount : 1, target?.explorer?.authRole);
  // One account per device; when only one user is asked for and more devices, the extra devices get more accounts too.
  while (engine !== 'web' && roles.length < deviceCount) {
    const next = pickRoles(usable, roles.length + 1).find(r => !roles.includes(r));
    if (!next) break;
    roles.push(next);
  }
  if (engine !== 'web' && roles.length < deviceCount) warnings.push(`Environment ${environment} has ${roles.length} usable test account(s) for ${deviceCount} device(s)`);
  const usernames: Record<string, string> = {};
  if (staging) for (const r of roles) { const u = testAccountUsername(r); if (u) usernames[r] = u; }
  if (engine !== 'web') {
    reasons.push(`${deviceCount} device${deviceCount > 1 ? 's' : ''}${counts.devices ? ' (asked for)' : users > 1 ? ' (one per user)' : ''}; a connected physical device first, otherwise the Mac's own ${platform === 'ios' ? 'simulators' : 'emulators'} (D-42)`);
    if (roles.length) reasons.push(`Accounts: ${roles.join(', ')}${roles.length > 1 ? ' (a different test account on each device)' : ''}`);
  }

  // Areas.
  const areas = matchAreas(t, cfg.featureMap ?? [], platform).slice(0, 4);
  if (areas.length) reasons.push(`Areas: ${areas.map(a => a.name).join('; ')}`);
  else reasons.push('Areas: none named; the run explores from the request text');
  const contact = /\b(?:messag\w*|chat\w*|call\w*|dm|texting)\b/.test(lower);
  const peerMessaging = engine !== 'web' && roles.length >= 2 && (contact || /\b(?:each other|between)\b/.test(lower));
  if (peerMessaging) reasons.push(`Each account messages and calls only the other test account${Object.keys(usernames).length ? ` (${roles.map(r => usernames[r] ?? r).join(' and ')})` : ''}; every other recipient is refused (D-42 item 7)`);

  const maxMinutes = minutesFromText(t, opts.effort);
  reasons.push(`${maxMinutes} minutes per device`);
  const strategy: PromptPlan['strategy'] = staging ? 'rule' : 'ai';

  return {
    text: t.slice(0, 500), project: name, platform, engine, environment, environmentKind: env?.kind ?? null, targetId: target?.id ?? null, packageName, flavor,
    deviceCount, devicePreference: /\b(?:emulators?|avds?|simulators?)\b/.test(lower) ? 'emulator' : /\b(?:physical|real (?:phone|device)|my phone|usb)\b/.test(lower) ? 'physical' : 'any',
    host: /\bmac(?:[- ]?mini)?\b|\bmac-lab\b/.test(lower) ? 'mac' : null, roles, peerMessaging, usernames, areas, maxMinutes, strategy, reasons, warnings,
  };
}

/** One row of `GET /devices` (the coordinator's devices table, grants aggregated, worker name joined when known). */
export type PromptDeviceRow = {id: string; platform?: string | null; kind?: string | null; avd_name?: string | null; info?: any; last_seen?: string | null;
  grants?: string[] | null; worker_name?: string | null; status?: string | null};
export type ChosenDevice = {id: string; kind: 'physical' | 'emulator' | 'simulator'; worker: string | null; label: string};
export type DeviceChoice = {ok: true; devices: ChosenDevice[]; source: 'physical' | 'emulator' | 'mixed'; notes: string[]}
  | {ok: false; reason: string; fix: string; notes: string[]; devices: ChosenDevice[]};

/*
 * One device rule for the dashboard and the coordinator (the dashboard's `connectedAndroidDevices` in apps/dashboard/src/api.ts
 * is this function): connected with a fresh heartbeat, Android, and a virtual device only when it is a TestingAgent-owned
 * `ta-*` AVD; physical devices first.
 */
const avdOf = (d: PromptDeviceRow) => String(d.info?.avd_name ?? d.avd_name ?? '');
const kindOf = (d: PromptDeviceRow): ChosenDevice['kind'] =>
  String(d.id).startsWith('ios:simulator:') || d.kind === 'simulator' ? 'simulator' : d.kind === 'emulator' || Boolean(avdOf(d)) || String(d.id).startsWith('emulator-') ? 'emulator' : 'physical';
const platformOf = (d: PromptDeviceRow) => (String(d.id).startsWith('ios:') ? 'ios' : d.platform ?? 'android');
/** Connected (`status` on the row or in `info`) with a heartbeat younger than `freshMs` (a row without `last_seen` counts as fresh). */
export function deviceConnectedRow(d: PromptDeviceRow, nowMs = Date.now(), freshMs = DEVICE_FRESH_MS): boolean {
  const status = d.status ?? d.info?.status;
  return status === 'connected' && (!d.last_seen || nowMs - Date.parse(String(d.last_seen)) < freshMs);
}
/** A physical device, or a TestingAgent-owned `ta-*` virtual device (never someone's own AVD). */
export const deviceOwnedRow = (d: PromptDeviceRow) => kindOf(d) === 'physical' || /^ta-/.test(avdOf(d)) || (kindOf(d) === 'simulator' && platformOf(d) === 'ios');
/** Connected, owned Android devices, physical first (stable order otherwise). Shared with the dashboard's device picker. */
export function connectedAndroidDevices<T extends PromptDeviceRow>(rows: readonly T[], nowMs = Date.now()): T[] {
  return (Array.isArray(rows) ? rows : []).filter(d => platformOf(d) === 'android' && deviceConnectedRow(d, nowMs) && deviceOwnedRow(d))
    .sort((a, b) => Number(kindOf(a) !== 'physical') - Number(kindOf(b) !== 'physical'));
}
const labelOf = (d: PromptDeviceRow) => avdOf(d) ? `${avdOf(d)} (${d.id})` : String(d.info?.description ?? '').match(/\bmodel:(\S+)/)?.[1]?.replace(/_/g, ' ') ?? d.id;
const onMac = (d: PromptDeviceRow) => /mac/i.test(String(d.worker_name ?? '')) || d.info?.site === 'mac-lab';

/**
 * Devices for a run (D-42 item 4). Candidates: right platform, connected with a fresh heartbeat, granted for the
 * package, and (virtual devices) TestingAgent-owned `ta-*` AVDs. Order: physical first (or emulators first when the
 * prompt asked for emulators), the Mac's devices first when the prompt named the Mac, and devices of one worker
 * together when several are needed. Never fails only because no physical device is present.
 */
export function chooseDevices(rows: readonly PromptDeviceRow[], req: {count: number; platform: 'android' | 'ios'; packageName: string; prefer?: PromptPlan['devicePreference']; host?: 'mac' | null; nowMs: number; freshMs?: number}): DeviceChoice {
  const notes: string[] = [];
  const all = (Array.isArray(rows) ? rows : []).filter(d => platformOf(d) === req.platform);
  const owned = deviceOwnedRow;
  const connected = req.platform === 'android' && req.freshMs === undefined ? connectedAndroidDevices(all, req.nowMs)
    : all.filter(d => deviceConnectedRow(d, req.nowMs, req.freshMs) && owned(d));
  const granted = connected.filter(d => (d.grants ?? []).includes(req.packageName));
  const physicalFirst = req.prefer !== 'emulator';
  const tier = (d: PromptDeviceRow) => (kindOf(d) === 'physical') === physicalFirst ? 0 : 1;
  const sorted = [...granted].sort((a, b) => tier(a) - tier(b) || Number(req.host === 'mac' && onMac(b)) - Number(req.host === 'mac' && onMac(a)) || a.id.localeCompare(b.id));
  let pick = sorted.slice(0, req.count);
  if (req.count > 1 && sorted.length >= req.count) {
    // Keep a multi-device run on one worker when that worker has enough devices (one host drives the pair).
    const worker = sorted[0]!.worker_name ?? null;
    const same = sorted.filter(d => (d.worker_name ?? null) === worker);
    if (same.length >= req.count) pick = same.slice(0, req.count);
  }
  const chosen: ChosenDevice[] = pick.map(d => ({id: d.id, kind: kindOf(d), worker: d.worker_name ?? null, label: labelOf(d)}));
  const virtualWord = req.platform === 'ios' ? 'simulator' : 'emulator';
  if (!granted.some(d => kindOf(d) === 'physical')) notes.push(`No physical ${req.platform === 'ios' ? 'iPhone' : 'Android phone'} is connected and allowed; using the ${req.host === 'mac' ? "Mac's own " : ''}${virtualWord}s (D-42)`);
  else if (req.prefer === 'emulator' && chosen.some(d => d.kind === 'physical')) notes.push(`Not enough ${virtualWord}s are ready; a connected physical device fills in`);
  if (chosen.length >= req.count) {
    const kinds = new Set(chosen.map(d => d.kind === 'physical' ? 'physical' : 'emulator'));
    return {ok: true, devices: chosen, source: kinds.size > 1 ? 'mixed' : kinds.has('physical') ? 'physical' : 'emulator', notes};
  }
  // Not enough: say exactly which devices exist and what each one needs.
  const ungranted = connected.filter(d => !(d.grants ?? []).includes(req.packageName));
  const offline = all.filter(d => owned(d) && !deviceConnectedRow(d, req.nowMs, req.freshMs));
  const need = req.count - chosen.length;
  const reason = `This run needs ${req.count} ${req.platform === 'ios' ? 'iOS' : 'Android'} device${req.count > 1 ? 's' : ''} allowed for ${req.packageName}; ${chosen.length ? `only ${chosen.length} ${chosen.length > 1 ? 'are' : 'is'} ready (${chosen.map(d => d.label).join(', ')})` : 'none is ready'}.`;
  const fixes: string[] = [];
  if (ungranted.length) fixes.push(`Allow TestingAgent on ${ungranted.slice(0, need).map(labelOf).join(' and ')} for ${req.packageName} (Devices page, "Allow")`);
  if (offline.length) fixes.push(`Start or reconnect ${offline.slice(0, need).map(labelOf).join(' and ')} (it was seen before but is not connected now)`);
  if (fixes.length === 0 || ungranted.length + offline.length < need)
    fixes.push(req.platform === 'ios'
      ? 'Boot the Mac\'s TestingAgent simulators on mac-lab and allow TestingAgent on them'
      : `Start the Mac's emulators on mac-lab (\`testingagent device avd start ta-small-phone\` and \`testingagent device avd start ta-large-phone\`), then allow TestingAgent on them for ${req.packageName}`);
  return {ok: false, reason, fix: fixes.join('; ') + '.', notes, devices: chosen};
}

/**
 * Plain-language helpers for the friendly dashboard views (pure, no DOM, unit-tested).
 * Default views speak everyday words; the same data stays reachable one tap deeper for technical QA.
 */

/** What a project has to test, so that a website is not offered phone runs. Without a project, or with an older one that lists no targets, everything is offered. */
export function projectParts(project: any): {mobile: boolean; web: boolean; api: boolean} {
  const kinds = new Set((Array.isArray(project?.config?.targets) ? project.config.targets : []).map((t: any) => t?.kind));
  if (!kinds.size) return {mobile: true, web: true, api: true};
  return {mobile: kinds.has('flutter') || Boolean(project.config.packageName), web: kinds.has('web'), api: kinds.has('api')};
}

/** How much was tested, from the coverage ledger of `/analytics`. A page or call with findings was tested too. */
export function testedShare(ledger: any): {total: number; tested: number; pct: number | null; mobilePct: number; apiPct: number; webPct: number} | null {
  if (!ledger) return null;
  const part = (p: any) => {
    const total = Number(p?.total ?? 0);
    return {total, tested: Math.max(0, total - Number(p?.uncovered ?? 0) - Number(p?.skipped ?? 0))};
  };
  const pct = (p: {total: number; tested: number}) => (p.total ? Math.round((p.tested / p.total) * 100) : 0);
  const mobile = part(ledger.flutterRoutes), api = part(ledger.apiOps), web = part(ledger.webRoutes);
  const all = {total: mobile.total + api.total + web.total, tested: mobile.tested + api.tested + web.tested};
  return {...all, pct: all.total ? pct(all) : null, mobilePct: pct(mobile), apiPct: pct(api), webPct: pct(web)};
}

/* ---------- redaction for anything shown on a shareable report ---------- */

const PATTERNS: [RegExp, string][] = [
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email hidden]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[token hidden]'],
  [/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[token hidden]'],
  [/\b(?:sk|pk|ghp|gho|xox[abp]|AKIA)[-_A-Za-z0-9]{12,}\b/g, '[token hidden]'],
  [/\b(?:token|secret|password|passwd|api[_-]?key|authorization|cookie)\s*[:=]\s*\S+/gi, '[secret hidden]'],
  [/\b[0-9a-f]{32,}\b/gi, '[token hidden]'],
  // phone numbers: optional +country, then 8-15 digits with common separators
  [/(?<![\w.])\+?\d[\d\s().-]{7,}\d(?![\w.])/g, '[phone hidden]'],
];

/** Hide emails, phone numbers, tokens and secrets. Dates (2026-12-04) and short numbers are left alone. */
export function redactForShare(text: unknown): string {
  let s = String(text ?? '');
  for (const [re, to] of PATTERNS) {
    s = s.replace(re, m => (to === '[phone hidden]' && (/^\d{4}-\d{2}-\d{2}$/.test(m.trim()) || m.replace(/\D/g, '').length < 8) ? m : to));
  }
  return s;
}

/* ---------- confidence in everyday words ---------- */

export type Confidence = {label: 'Confirmed' | 'Likely' | 'Seen once' | 'Not checked yet'; tone: 'bad' | 'warn' | 'info' | 'muted'; detail: string};

/** "Reproduced 3 of 3" = Confirmed. Uses recorded reproduction counts first, then the evidence ladder (E2+ = confirmed). */
export function confidenceOf(inc: any): Confidence {
  const d = inc?.details ?? {};
  const r = d.reproduction ?? d.repro ?? {};
  const attempts = Number(r.attempts ?? d.attempts ?? NaN);
  const ok = Number(r.reproduced ?? r.reproducedAttempts ?? d.reproducedAttempts ?? NaN);
  if (Number.isFinite(attempts) && Number.isFinite(ok) && attempts > 0) {
    const txt = `Reproduced ${ok} of ${attempts} times`;
    if (ok === attempts) return {label: 'Confirmed', tone: 'bad', detail: txt};
    if (ok > 0) return {label: 'Likely', tone: 'warn', detail: txt};
    return {label: 'Seen once', tone: 'info', detail: txt};
  }
  const lvl = inc?.evidence_level;
  if (typeof lvl === 'number') {
    if (lvl >= 2) return {label: 'Confirmed', tone: 'bad', detail: 'Reproduced on a clean run'};
    if (lvl === 1) return {label: 'Likely', tone: 'warn', detail: 'Two separate signs of the problem'};
    return {label: 'Seen once', tone: 'info', detail: 'Seen once, not yet repeated'};
  }
  if (inc?.status === 'verified') return {label: 'Confirmed', tone: 'bad', detail: 'Verified'};
  const n = Number(inc?.occurrence_count ?? 1);
  return n > 1 ? {label: 'Likely', tone: 'warn', detail: `Seen ${n} times`} : {label: 'Not checked yet', tone: 'muted', detail: 'Not repeated yet'};
}

/** Status bucket for the New / Confirmed filter. */
export function bugBucket(inc: any): 'new' | 'confirmed' | 'closed' {
  if (['resolved', 'dismissed'].includes(inc?.status)) return 'closed';
  return confidenceOf(inc).label === 'Confirmed' ? 'confirmed' : 'new';
}

/* ---------- titles, screens, areas ---------- */

const JARGON: [RegExp, string][] = [
  [/\bHTTP\s*5\d\d\b/gi, 'a server error'],
  [/\bHTTP\s*4\d\d\b/gi, 'a request error'],
  [/\bnull ?pointer( exception)?\b/gi, 'something missing'],
  [/\buncaught\b/gi, 'unexpected'],
  [/\b(?:RenderFlex|overflow(?:ed)? by [\d.]+ pixels?)\b/gi, 'content does not fit on the screen'],
  [/\bANR\b/g, 'the app froze'],
  [/\bexception\b/gi, 'error'],
];

/** Everyday-words title: strips signatures, stack residue and jargon; falls back to a sentence from the screen. */
export function plainTitle(inc: any): string {
  let t = String(inc?.title ?? '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^\[[^\]]{1,40}\]\s*/, '').replace(/^[a-z0-9_.-]+\/[a-z0-9_.-]+@\S+:?\s*/i, '');
  for (const [re, to] of JARGON) t = t.replace(re, to);
  t = t.replace(/\s*\(?\b(?:at|in)\s+[\w./\\-]+\.(?:dart|ts|tsx|js|kt|java):\d+\)?/gi, '').replace(/[`]/g, '').trim();
  if (!t || t.length < 4) t = `Something went wrong on ${screenName(inc?.location)}`;
  t = t.charAt(0).toUpperCase() + t.slice(1);
  return t.length > 140 ? t.slice(0, 137).trimEnd() + '...' : t;
}

/** "/me/settings/language" -> "Settings / Language". Root -> "Home screen". */
export function screenName(route?: string | null): string {
  const r = String(route ?? '').trim();
  if (!r || r === '/' || r === '-') return 'Home screen';
  const parts = r.split('?')[0].split('/').filter(Boolean).filter(p => !/^(me|app|v\d+)$/i.test(p) || r.split('/').filter(Boolean).length === 1)
    .map(p => (/^[:{]/.test(p) || /^[0-9a-f-]{8,}$/i.test(p) ? 'item' : p.replace(/[-_]+/g, ' ')));
  const s = parts.map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' / ');
  return s || 'Home screen';
}

export type FeatureLike = {name: string; area?: string; routes: string[]};

function routeMatches(pattern: string, route: string): boolean {
  const p = pattern.replace(/\{[^}]+\}|:[A-Za-z_]+/g, '*');
  if (p.endsWith('*')) return route.startsWith(p.slice(0, -1).replace(/\*/g, ''));
  return route === p || route.startsWith(p.replace(/\/$/, '') + '/');
}

/** Feature area name (from the project's feature map) for a route; falls back to the first path word. */
export function featureAreaOf(route: string | null | undefined, featureMap?: FeatureLike[] | null): string {
  const r = String(route ?? '/').split('?')[0] || '/';
  let best: {name: string; len: number} | null = null;
  for (const f of featureMap ?? []) {
    for (const p of f.routes ?? []) {
      if (routeMatches(p, r) && (!best || p.length > best.len)) best = {name: f.name, len: p.length};
    }
  }
  if (best) return best.name;
  const first = r.split('/').filter(Boolean)[0];
  return first ? first.charAt(0).toUpperCase() + first.slice(1).replace(/[-_]+/g, ' ') : 'General';
}

/* ---------- steps in plain words ---------- */

/** Turns raw step text ("tap #btn-login", "tap Login") into a short plain sentence. Numbering is added by the view. */
export function plainStep(step: unknown): string {
  let s = String(step ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(/^\d+[.)]\s*/, '');
  const m = s.match(/^(tap|click|press)\s+(?:on\s+)?["'`]?(.+?)["'`]?$/i);
  if (m) {
    const target = m[2].replace(/^[#.]/, '').replace(/[-_]+/g, ' ').replace(/^(btn|button)\s+/i, '');
    return `Tap "${target}"`;
  }
  const t = s.match(/^(type|enter|input|fill)\s+["'`]?(.+?)["'`]?\s+(?:in|into)\s+["'`]?(.+?)["'`]?$/i);
  if (t) return `Type in the "${t[3].replace(/^[#.]/, '').replace(/[-_]+/g, ' ')}" field`;
  const o = s.match(/^(open|navigate(?: to)?|goto|go to|visit)\s+(\S+)$/i);
  if (o) return `Open ${screenName(o[2])}`;
  if (/^(back|go back|press back)$/i.test(s)) return 'Go back';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function plainSteps(inc: any, card?: any, replaySteps?: {plainTitle?: string}[]): string[] {
  const fromCard = Array.isArray(card?.minimal_steps) ? card.minimal_steps : Array.isArray(card?.minimalSteps) ? card.minimalSteps : [];
  const raw: string[] = fromCard.length ? fromCard : (replaySteps ?? []).map(s => String(s.plainTitle ?? '')).filter(Boolean);
  const out = raw.map(plainStep).filter(Boolean).slice(0, 12);
  if (!out.length) return [`Open ${screenName(inc?.location)}`, 'Look for the problem described above'];
  return out;
}

/* ---------- device ---------- */

export function deviceName(inc: any, job?: any, devices?: any[]): string {
  const prof = String(inc?.device_profile ?? '').trim();
  const id = job?.device_id ?? job?.deviceId;
  const dev = (devices ?? []).find(d => d.id === id);
  const model = String(dev?.info?.description ?? '').match(/\bmodel:([^\s]+)/)?.[1]?.replace(/_/g, ' ');
  if (model) return model;
  if (dev?.info?.avd_name) return `${dev.info.avd_name} (practice phone)`;
  if (prof && prof !== 'any') return prof.replace(/[_-]+/g, ' ');
  return job?.surface === 'web' || inc?.surface === 'web' ? 'Web browser' : 'Not recorded';
}

/* ---------- run map (screens visited) ---------- */

export type MapNode = {route: string; label: string; visits: number; defects: number; shotId?: string; level: number; col: number; first: number};
export type MapEdge = {from: string; to: string; count: number};
export type RunMap = {nodes: MapNode[]; edges: MapEdge[]; levels: number};

/** Builds a screens-visited graph from replay `alignedSteps` (or plain trace rows). Layered left-to-right by first visit. */
export function buildRunMap(steps: any[]): RunMap {
  const nodes = new Map<string, MapNode>();
  const edges = new Map<string, MapEdge>();
  const touch = (route: string, i: number) => {
    let n = nodes.get(route);
    if (!n) nodes.set(route, (n = {route, label: screenName(route), visits: 0, defects: 0, level: 0, col: 0, first: i}));
    return n;
  };
  steps.forEach((s, i) => {
    const from = String(s.fromRoute ?? s.toRoute ?? '/');
    const to = String(s.toRoute ?? s.fromRoute ?? '/');
    const a = touch(from, i);
    const b = touch(to, i);
    if (from !== to) {
      b.visits++;
      const k = `${from}\u0000${to}`;
      const e = edges.get(k) ?? {from, to, count: 0};
      e.count++;
      edges.set(k, e);
    } else if (a.visits === 0) a.visits++;
    const defects = Array.isArray(s.defects) ? s.defects.length : 0;
    b.defects += defects;
    const shot = s.afterShot?.artifact?.id ?? s.beforeShot?.artifact?.id ?? s.screenshotId;
    if (shot && !b.shotId) b.shotId = shot;
    const bshot = s.beforeShot?.artifact?.id;
    if (bshot && !a.shotId) a.shotId = bshot;
  });
  for (const n of nodes.values()) n.visits = Math.max(n.visits, 1);
  // level = shortest hop count from the first screen (BFS); unreachable nodes go after their first-visit order
  const list = [...nodes.values()].sort((x, y) => x.first - y.first);
  const adj = new Map<string, string[]>();
  for (const e of edges.values()) adj.set(e.from, [...(adj.get(e.from) ?? []), e.to]);
  const level = new Map<string, number>();
  for (const root of list) {
    if (level.has(root.route)) continue;
    const base = level.size ? Math.max(...level.values()) + 1 : 0;
    level.set(root.route, base);
    const q = [root.route];
    while (q.length) {
      const cur = q.shift()!;
      for (const nx of adj.get(cur) ?? []) if (!level.has(nx)) { level.set(nx, level.get(cur)! + 1); q.push(nx); }
    }
  }
  const colCount = new Map<number, number>();
  for (const n of list) {
    n.level = level.get(n.route) ?? 0;
    n.col = colCount.get(n.level) ?? 0;
    colCount.set(n.level, n.col + 1);
  }
  return {nodes: list, edges: [...edges.values()], levels: Math.max(0, ...list.map(n => n.level)) + 1};
}

/** Route coverage: which known screens of the app this run reached. Known = feature map routes (wildcards not counted). */
export function routeCoverage(visited: string[], featureMap?: FeatureLike[] | null) {
  const v = new Set(visited.map(r => r.split('?')[0]));
  const areas = (featureMap ?? []).map(f => {
    const hit = [...v].some(r => f.routes.some(p => routeMatches(p, r)));
    return {name: f.name, hit};
  });
  const covered = areas.filter(a => a.hit).length;
  return {screens: v.size, areas, covered, total: areas.length, pct: areas.length ? Math.round((covered / areas.length) * 100) : null};
}

/* ---------- gallery grouping ---------- */

export type Shot = {id: string; name: string; route: string; jobId: string; at?: string};

export function groupShotsByScreen(shots: Shot[]): {route: string; label: string; shots: Shot[]}[] {
  const m = new Map<string, Shot[]>();
  for (const s of shots) m.set(s.route, [...(m.get(s.route) ?? []), s]);
  return [...m.entries()].map(([route, list]) => ({route, label: screenName(route), shots: list.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))}))
    .sort((a, b) => b.shots.length - a.shots.length || a.label.localeCompare(b.label));
}

/** Best-effort screen for a screenshot file name like "ux-pixel7-me-settings.png" or "step-004-home.png". */
export function routeFromShotName(name: string, knownRoutes: string[] = []): string {
  const slug = (r: string) => (!r || r === '/' ? 'root' : r.replace(/^\/+/, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase());
  const n = name.toLowerCase().replace(/\.\w+$/, '');
  const hit = knownRoutes.filter(r => slug(r) !== 'root' && n.includes(slug(r))).sort((a, b) => slug(b).length - slug(a).length)[0];
  if (hit) return hit;
  const tail = n.replace(/^(ux|step|shot|screen|screenshot)[-_]/, '').replace(/^\d+[-_]/, '').replace(/^(pixel|iphone|galaxy)[\w]*?[-_]/, '');
  return '/' + (tail.replace(/[-_]+/g, '/') || 'unknown');
}

/* ---------- pagination ---------- */

export function paginate<T>(items: T[], page: number, size: number): {items: T[]; pages: number; page: number} {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const p = Math.min(Math.max(0, page), pages - 1);
  return {items: items.slice(p * size, p * size + size), pages, page: p};
}

/* ---------- hash routing ---------- */

export type Route = {kind: 'tab'; tab: string} | {kind: 'bug' | 'run' | 'report-bug' | 'report-run'; id: string};
const ID = /^[a-f0-9-]{36}$/;

export function parseHash(hash: string, validTabs: readonly string[], fallback: string): Route {
  const h = hash.replace(/^#\/?/, '');
  const m = h.match(/^(bug|run|report\/bug|report\/run)\/([a-f0-9-]{36})$/);
  if (m && ID.test(m[2])) return {kind: m[1].replace('/', '-') as any, id: m[2]};
  return {kind: 'tab', tab: validTabs.includes(h) ? h : fallback};
}

export function routeHash(r: Route): string {
  return r.kind === 'tab' ? '#' + r.tab : '#' + r.kind.replace('-', '/') + '/' + r.id;
}

/* ---------- plain-text report (copy / share) ---------- */

export function bugReportText(b: {title: string; screen: string; area: string; steps: string[]; confidence: string; device: string; when: string; notes?: string}): string {
  return redactForShare([
    `Bug: ${b.title}`, `Where: ${b.screen} (${b.area})`, `How sure: ${b.confidence}`, `Device: ${b.device}`, `Found: ${b.when}`, '',
    'Steps to reproduce:', ...b.steps.map((s, i) => `${i + 1}. ${s}`), ...(b.notes ? ['', b.notes] : []),
  ].join('\n'));
}

/* ---------- connection state: stay quiet unless the link has been down for a while ---------- */

export const CONNECTION_GRACE_MS = 10_000;

/** 'ok' = connected (a tiny dot); 'blip' = reconnecting for under 10 s (show nothing); 'down' = lost for over 10 s (show a notice). */
export function connectionState(connected: boolean, downSince: number | null, now: number): 'ok' | 'blip' | 'down' {
  if (connected) return 'ok';
  if (downSince == null) return 'blip';
  return now - downSince > CONNECTION_GRACE_MS ? 'down' : 'blip';
}

/* ---------- run evidence (every uploaded file of a finished run) ---------- */

export type RunShot = {id: string; name: string; order: number; label: string; caption: string; size: number};
export type RunFileKind = 'picture' | 'log' | 'data' | 'test' | 'other';
export type RunFile = {id: string; name: string; kind: RunFileKind; kindLabel: string; size: number; mime: string};

const IMG_RE = /\.(png|jpe?g|webp)$/i;
export const isImageArtifact = (a: any): boolean => Boolean(a) && (String(a.mime ?? '').startsWith('image/') || IMG_RE.test(String(a.name ?? '')));
const isAvailable = (a: any): boolean => !a?.status || a.status === 'available';

/** Explorer shots are named `shot-<device>-<screen>-<n>.png`; n counts shots in run order. Returns n (or null) and the screen words. */
export function parseShotName(name: string): {n: number | null; words: string} {
  const base = String(name ?? '').replace(/\.\w+$/, '');
  const m = base.match(/^shot-[^-]+-(.*?)-(\d+)$/i);
  if (!m) return {n: null, words: base.replace(/[-_]+/g, ' ').trim()};
  return {n: Number(m[2]), words: m[1].replace(/[-_]+/g, ' ').trim()};
}

/**
 * All pictures of a run in run order, each with a plain caption. Order comes from the number in the file name (the
 * artifact row has no order field), else upload order. Route comes from `capturedScreens` (job result) when it names the file.
 */
export function runShots(artifacts: any[] | null | undefined, capturedScreens?: any[] | null): RunShot[] {
  const routeBy = new Map<string, string>();
  for (const c of Array.isArray(capturedScreens) ? capturedScreens : []) if (c?.artifactName && c?.route) routeBy.set(String(c.artifactName), String(c.route));
  const imgs = (artifacts ?? []).filter(a => isAvailable(a) && isImageArtifact(a));
  const rows = imgs.map((a, i) => ({a, i, p: parseShotName(a.name)}));
  rows.sort((x, y) => (x.p.n ?? Infinity) - (y.p.n ?? Infinity) || x.i - y.i);
  return rows.map((r, k) => {
    const route = routeBy.get(String(r.a.name));
    const label = route ? screenName(route) : r.p.words ? r.p.words.charAt(0).toUpperCase() + r.p.words.slice(1) : 'Screen';
    return {id: String(r.a.id), name: String(r.a.name), order: k + 1, label, caption: `${k + 1}. ${label}`, size: Number(r.a.size) || 0};
  });
}

export function runFileKind(a: {name?: string; mime?: string}): {kind: RunFileKind; label: string} {
  const n = String(a.name ?? '').toLowerCase();
  if (isImageArtifact(a)) return {kind: 'picture', label: 'Picture'};
  if (/\.(log|txt)$/.test(n)) return {kind: 'log', label: 'Log'};
  if (/\.(json|jsonl|md)$/.test(n)) return {kind: 'data', label: 'Data'};
  if (/\.(ya?ml|dart)$/.test(n)) return {kind: 'test', label: 'Replay / test'};
  return {kind: 'other', label: 'File'};
}

/** Files of a run sorted by kind then name; files that never finished uploading are counted apart. */
export function runFiles(artifacts: any[] | null | undefined): {files: RunFile[]; unavailable: number} {
  const all = artifacts ?? [];
  const files = all.filter(isAvailable).map(a => {
    const k = runFileKind(a);
    return {id: String(a.id), name: String(a.name), kind: k.kind, kindLabel: k.label, size: Number(a.size) || 0, mime: String(a.mime ?? '')};
  });
  const rank: Record<RunFileKind, number> = {data: 0, log: 1, test: 2, other: 3, picture: 4};
  files.sort((a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name));
  return {files, unavailable: all.filter(a => !isAvailable(a)).length};
}

/* ---------- D-42: honest "could not run" answers and linked prompt runs ---------- */

/** Why a run could not run and what fixes it, from the job's summary and details (plain words; undefined when unknown). */
export function explainBlocked(summary?: string | null, details?: any): {why: string; fix: string} | undefined {
  const s = String(summary ?? '');
  const reason = String(details?.reason ?? details?.errorClass ?? '');
  if (/Target unavailable/i.test(s) && /ECONNREFUSED|unreachable|timed? ?out|ENOTFOUND/i.test(s))
    return {why: 'The test server for this environment is not running, so the test did not start.',
      fix: 'Start that environment\'s server (docs/OPERATIONS.md), or ask for the mobile app ("on two emulators", "on the phone") to test against staging-live instead.'};
  if (/Target unavailable/i.test(s)) return {why: 'The test server did not answer its health check, so the test did not start.', fix: 'Check that the environment\'s server is up, then run the test again.'};
  if (reason === 'build-missing' || /no APK with the job's sha256/i.test(s))
    return {why: 'The app build this run needs is not on the device host.', fix: 'Rebuild or re-import the build for this environment, then run the test again.'};
  if (/disconnected|device-offline|not connected/i.test(s + ' ' + reason))
    return {why: 'The device went away during the run.', fix: 'Reconnect the phone or restart the emulator on the Mac, then run the test again.'};
  if (/grant/i.test(s)) return {why: 'TestingAgent is not allowed on this device for the app.', fix: 'Allow TestingAgent on the device (Devices page), then run the test again.'};
  if (/disk|host-disk-low/i.test(s + ' ' + reason)) return {why: 'The device host is low on disk space.', fix: 'Free disk space on the device host (mac-lab keeps a 10 GB floor), then run the test again.'};
  if (/not a test account|test accounts? only|clearState/i.test(s)) return {why: 'A staging safety rule stopped the run before it touched the app.', fix: 'Use the staging test accounts and keep app data (clearState off); the reason above names the rule.'};
  return undefined;
}

/** The dashboard prompt run a job belongs to (`input.promptRun.id`, or the idempotency key `prompt-run:<id>:<n>`). */
export function promptRunIdOf(job: any): string | undefined {
  const id = job?.input?.promptRun?.id;
  if (typeof id === 'string' && id) return id;
  return String(job?.idempotency_key ?? '').match(/^prompt-run:([0-9a-f-]{36}):/)?.[1];
}

import {resolveFeaturesForRoute, type FeatureMapEntry} from './feature-map.ts';

/**
 * W10 X2.3 route unlockers, static part (pure; no file system access — callers pass `{file, text}` pairs).
 *
 *  1. `extractNavGraph` reads Flutter/Dart source and finds the declared routes (`GoRoute(path:)`, nested GoRoutes,
 *     `MaterialApp(routes: {...})`), which screen opens which route (`context.go/push/goNamed/pushNamed`,
 *     `GoRouter.of(context)...`, `Navigator.pushNamed`, `Navigator.push(MaterialPageRoute(builder: ...))`), and which
 *     API paths the client calls (`.get/.post/.put/.patch/.delete` with a path literal or constant).
 *     Output: a route graph, the API operation list, and the argument routes (routes whose builder needs an argument
 *     object through `state.extra` / `settings.arguments`, which a direct jump cannot supply).
 *  2. `planRouteUnlockers`: for each unreached route, the nearest known cell that can open it (fewest replay steps
 *     plus navigation hops), so the explorer aims at it by tapping instead of jumping.
 *  3. Account-role slots and per-field-type valid/edge inputs, as data.
 *
 * The scanner is a lexical scanner, not a Dart parser: it strips comments, follows brackets and string literals, and
 * reports what it could not resolve (`unresolved`) instead of guessing.
 */

export type DartSource = {file: string; text: string};
export type ArgumentKind = 'none' | 'path-param' | 'extra' | 'both';
export type NavRoute = {path: string; name?: string; screen?: string; file: string; line: number; params: string[]; argumentKind: ArgumentKind; feature?: string};
export type NavEdge = {fromScreen: string | null; fromRoutes: string[]; toRoute: string; via: string; file: string; line: number; passesArgument: boolean};
export type ApiCall = {method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; file: string; line: number; screen: string | null; feature?: string};
export type UnresolvedCall = {file: string; line: number; via: string; expr: string};
export type NavGraph = {
  routes: NavRoute[];
  edges: NavEdge[];
  apiCalls: ApiCall[];
  /** Routes whose builder needs an argument object (state.extra / settings.arguments). */
  argumentRoutes: string[];
  /** Routes with path parameters only (fillable from seeds). */
  paramRoutes: string[];
  unresolved: UnresolvedCall[];
};

// ---------------------------------------------------------------------------------------------------------------
// Lexing helpers.
// ---------------------------------------------------------------------------------------------------------------

/** Replace comments with spaces (newlines kept, so offsets and line numbers stay valid). Strings are preserved. */
export function stripDartComments(src: string): string {
  let out = '';
  for (let i = 0; i < src.length;) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') { out += ' '; i++; } continue; }
    if (c === '/' && n === '*') {
      let depth = 0;
      while (i < src.length) {
        if (src[i] === '/' && src[i + 1] === '*') { depth++; out += '  '; i += 2; continue; }
        if (src[i] === '*' && src[i + 1] === '/') { depth--; out += '  '; i += 2; if (!depth) break; continue; }
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      const end = stringEnd(src, i);
      out += src.slice(i, end);
      i = end;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Index just past the string literal starting at `i` (handles raw, triple-quoted and `${...}` interpolation). */
function stringEnd(src: string, i: number): number {
  const raw = src[i - 1] === 'r';
  const q = src[i];
  const triple = src.slice(i, i + 3) === q.repeat(3);
  let j = i + (triple ? 3 : 1);
  while (j < src.length) {
    if (!raw && src[j] === '\\') { j += 2; continue; }
    if (!raw && src[j] === '$' && src[j + 1] === '{') { j = matchClose(src, j + 1, '{', '}') + 1; continue; }
    if (triple ? src.slice(j, j + 3) === q.repeat(3) : src[j] === q) return j + (triple ? 3 : 1);
    if (!triple && src[j] === '\n') return j;
    j++;
  }
  return j;
}

/** Index of the bracket closing the one at `open` (skipping strings). */
function matchClose(src: string, open: number, o: string, c: string): number {
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    const ch = src[j];
    if (ch === "'" || ch === '"') { j = stringEnd(src, j) - 1; continue; }
    if (ch === o) depth++;
    else if (ch === c && --depth === 0) return j;
  }
  return src.length - 1;
}

const lineAt = (src: string, offset: number) => {
  let n = 1;
  for (let i = 0; i < offset && i < src.length; i++) if (src[i] === '\n') n++;
  return n;
};

/** Split a call's argument text at top-level commas. */
function topLevelArgs(args: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let j = 0; j < args.length; j++) {
    const ch = args[j];
    if (ch === "'" || ch === '"') { j = stringEnd(args, j) - 1; continue; }
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    else if (ch === ',' && depth === 0) { out.push(args.slice(start, j).trim()); start = j + 1; }
  }
  const last = args.slice(start).trim();
  if (last) out.push(last);
  return out;
}

const namedArg = (args: string[], name: string) => args.find(a => new RegExp(`^${name}\\s*:`).test(a))?.replace(new RegExp(`^${name}\\s*:\\s*`), '');
const positional = (args: string[]) => args.filter(a => !/^[A-Za-z_]\w*\s*:(?!:)/.test(a));

/**
 * Value of a string expression: literals (interpolation → `:param`), `+` concatenation, constant references.
 * Returns undefined when it is not statically known.
 */
function stringValue(expr: string, consts: Map<string, string>): string | undefined {
  const parts = splitConcat(expr.trim());
  let out = '';
  for (const p of parts) {
    const lit = /^r?(['"])(?:\1\1)?([\s\S]*?)(?:\1\1)?\1$/.exec(p);
    if (lit) {
      out += lit[2].replace(/\$\{[^}]*\}|\$[A-Za-z_]\w*/g, ':param');
      continue;
    }
    const ref = p.replace(/^const\s+/, '').replace(/\.toString\(\)$/, '');
    const known = consts.get(ref) ?? (ref.includes('.') ? undefined : consts.get(ref));
    if (known !== undefined) { out += known; continue; }
    if (/^[A-Za-z_][\w.]*$/.test(ref) || /\.\w+\(\)$/.test(ref) || /^[A-Za-z_][\w.]*\.(id|uuid|slug)$/.test(ref)) {
      // A variable inside a path: only meaningful after a literal prefix (`'/post/' + id`).
      if (out) { out += ':param'; continue; }
    }
    return undefined;
  }
  return out;
}

function splitConcat(expr: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let j = 0; j < expr.length; j++) {
    const ch = expr[j];
    if (ch === "'" || ch === '"') { j = stringEnd(expr, j) - 1; continue; }
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    else if (ch === '+' && depth === 0) { out.push(expr.slice(start, j).trim()); start = j + 1; }
  }
  out.push(expr.slice(start).trim());
  return out.filter(Boolean);
}

const joinPath = (parent: string, child: string) => (child.startsWith('/') ? child : `${parent.replace(/\/$/, '')}/${child}`).replace(/\/{2,}/g, '/');
const paramsOf = (path: string) => [...path.matchAll(/:([A-Za-z_]\w*)/g)].map(m => m[1]).filter(p => p !== 'param');

/** Does a concrete or partially known path match a declared route pattern? */
export function routeMatches(pattern: string, path: string): boolean {
  const a = pattern.split('?')[0].split('/').filter(Boolean), b = path.split('?')[0].split('/').filter(Boolean);
  if (a.length !== b.length) return false;
  return a.every((seg, i) => seg === b[i] || seg.startsWith(':') || b[i] === ':param' || /^\d+$/.test(b[i]) && seg.startsWith(':'));
}

// ---------------------------------------------------------------------------------------------------------------
// Extraction.
// ---------------------------------------------------------------------------------------------------------------

type ClassSpan = {name: string; screen: string; start: number; end: number};

function classSpans(src: string): ClassSpan[] {
  const spans: ClassSpan[] = [];
  const re = /\bclass\s+([A-Z_]\w*)(?:<[^>{]*>)?\s+extends\s+([A-Z_]\w*)(?:\s*<\s*([A-Z_]\w*)\s*>)?[^{]*\{/g;
  for (const m of src.matchAll(re)) {
    const open = m.index! + m[0].length - 1;
    const end = matchClose(src, open, '{', '}');
    const screen = /State$/.test(m[2]) && m[3] ? m[3] : m[1];
    spans.push({name: m[1], screen, start: open, end});
  }
  return spans;
}

const screenAt = (spans: ClassSpan[], offset: number) => spans.filter(s => s.start <= offset && offset <= s.end).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0]?.screen ?? null;

function constants(sources: {file: string; src: string}[]) {
  const consts = new Map<string, string>();
  const bareNames = new Map<string, string | null>();
  for (const {src} of sources) {
    for (const cls of src.matchAll(/\bclass\s+([A-Z_]\w*)[^{]*\{/g)) {
      const open = cls.index! + cls[0].length - 1;
      const body = src.slice(open, matchClose(src, open, '{', '}'));
      for (const m of body.matchAll(/\bstatic\s+(?:const|final)\s+(?:String\s+)?([A-Za-z_]\w*)\s*=\s*(r?'[^'\n]*'|r?"[^"\n]*")\s*;/g)) {
        const v = stringValue(m[2], new Map());
        if (v === undefined) continue;
        consts.set(`${cls[1]}.${m[1]}`, v);
        // Inside its own class a static is referenced bare; keep the bare name only while it is unambiguous.
        const bare = bareNames.get(m[1]);
        bareNames.set(m[1], bare === undefined || bare === v ? v : null);
      }
    }
    for (const m of src.matchAll(/^(?:const|final)\s+(?:String\s+)?([A-Za-z_]\w*)\s*=\s*(r?'[^'\n]*'|r?"[^"\n]*")\s*;/gm)) {
      const v = stringValue(m[2], new Map());
      if (v !== undefined) consts.set(m[1], v);
    }
  }
  for (const [name, v] of bareNames) if (v !== null && !consts.has(name)) consts.set(name, v);
  return consts;
}

const SCREEN_CTOR = /\b(?:const\s+)?([A-Z]\w*(?:Screen|Page|View|Shell|Tab))\s*\(/;
const NEEDS_ARGUMENT = /\bstate\.extra\b|\bsettings\.arguments\b|ModalRoute\.of\([^)]*\)\??\.settings\.arguments/;

export function extractNavGraph(files: DartSource[], opts: {featureMap?: FeatureMapEntry[]} = {}): NavGraph {
  const sources = files.map(f => ({file: f.file, src: stripDartComments(f.text)}));
  const consts = constants(sources);
  const routes: NavRoute[] = [];
  const pendingEdges: (Omit<NavEdge, 'fromRoutes' | 'toRoute'> & {target: {path?: string; name?: string; screen?: string}})[] = [];
  const apiCalls: ApiCall[] = [];
  const unresolved: UnresolvedCall[] = [];

  for (const {file, src} of sources) {
    const spans = classSpans(src);
    // GoRoute declarations (nested routes join their parent's path).
    const goRoutes: {start: number; end: number; path: string; raw: NavRoute}[] = [];
    for (const m of src.matchAll(/\bGoRoute\s*\(/g)) {
      const open = m.index! + m[0].length - 1, close = matchClose(src, open, '(', ')');
      const args = topLevelArgs(src.slice(open + 1, close));
      const pathExpr = namedArg(args, 'path');
      const path = pathExpr === undefined ? undefined : stringValue(pathExpr, consts);
      if (path === undefined) { unresolved.push({file, line: lineAt(src, m.index!), via: 'GoRoute', expr: (pathExpr ?? '').slice(0, 80)}); continue; }
      const nameExpr = namedArg(args, 'name');
      const name = nameExpr === undefined ? undefined : stringValue(nameExpr, consts);
      const builder = namedArg(args, 'builder') ?? namedArg(args, 'pageBuilder') ?? '';
      const screen = SCREEN_CTOR.exec(builder)?.[1];
      const extra = NEEDS_ARGUMENT.test(builder);
      goRoutes.push({start: open, end: close, path, raw: {path, ...(name ? {name} : {}), ...(screen ? {screen} : {}), file, line: lineAt(src, m.index!), params: [], argumentKind: extra ? 'extra' : 'none'}});
    }
    for (const g of goRoutes) {
      const parents = goRoutes.filter(p => p !== g && p.start < g.start && g.end < p.end).sort((a, b) => b.start - a.start);
      let full = g.path;
      for (const p of parents) full = joinPath(p.path, full);
      if (!full.startsWith('/')) full = '/' + full;
      const params = paramsOf(full);
      const kind: ArgumentKind = g.raw.argumentKind === 'extra' ? (params.length ? 'both' : 'extra') : params.length ? 'path-param' : 'none';
      routes.push({...g.raw, path: full, params, argumentKind: kind});
    }
    // MaterialApp(routes: {'/x': (context) => XScreen()}) and onGenerateRoute `case '/x':`.
    for (const m of src.matchAll(/(r?'\/[^'\n]*'|r?"\/[^"\n]*"|[A-Z]\w*\.[a-zA-Z_]\w*)\s*:\s*\(\s*\w*\s*\)\s*=>\s*(?:const\s+)?([A-Z]\w*)\s*\(/g)) {
      const path = stringValue(m[1], consts);
      if (!path?.startsWith('/')) continue;
      const after = src.slice(m.index!, matchClose(src, src.indexOf('(', m.index! + m[0].length - 1), '(', ')') + 1);
      const extra = NEEDS_ARGUMENT.test(after);
      if (!routes.some(r => r.path === path)) routes.push({path, screen: m[2], file, line: lineAt(src, m.index!), params: paramsOf(path), argumentKind: extra ? 'extra' : paramsOf(path).length ? 'path-param' : 'none'});
    }
    // Navigation calls.
    const navRe = /\b(context|GoRouter\.of\(\s*\w+\s*\)|Navigator\.of\(\s*\w+\s*\)|Navigator|router|_router|appRouter)\s*\.\s*(go|push|pushReplacement|replace|goNamed|pushNamed|pushReplacementNamed|replaceNamed|popAndPushNamed|pushNamedAndRemoveUntil)\s*(?:<[^>()]*>)?\s*\(/g;
    for (const m of src.matchAll(navRe)) {
      const open = m.index! + m[0].length - 1, close = matchClose(src, open, '(', ')');
      const args = topLevelArgs(src.slice(open + 1, close));
      const pos = positional(args);
      const isNavigatorStatic = m[1] === 'Navigator';
      const expr = (isNavigatorStatic ? pos[1] : pos[0]) ?? '';
      const byName = /Named/.test(m[2]) && !/^Navigator/.test(m[1]);
      const value = stringValue(expr, consts);
      const passesArgument = !!namedArg(args, 'extra') || !!namedArg(args, 'arguments');
      const line = lineAt(src, m.index!), via = `${m[1].replace(/\(.*\)/, '(…)')}.${m[2]}`;
      if (value === undefined) { unresolved.push({file, line, via, expr: expr.slice(0, 80)}); continue; }
      pendingEdges.push({fromScreen: screenAt(spans, m.index!), via, file, line, passesArgument, target: byName ? {name: value} : {path: value}});
    }
    // Navigator.push(context, MaterialPageRoute(builder: (_) => XScreen(...)))
    for (const m of src.matchAll(/\bNavigator(?:\.of\(\s*\w+\s*\))?\s*\.\s*(push|pushReplacement|pushAndRemoveUntil)\s*\(/g)) {
      const open = m.index! + m[0].length - 1, close = matchClose(src, open, '(', ')');
      const body = src.slice(open, close);
      const target = /(?:MaterialPageRoute|CupertinoPageRoute|PageRouteBuilder)[\s\S]*?=>\s*(?:const\s+)?([A-Z]\w*)\s*\(/.exec(body)?.[1];
      if (!target) continue;
      const passesArgument = /=>\s*(?:const\s+)?[A-Z]\w*\s*\(\s*[a-z_]\w*\s*:/.test(body);
      pendingEdges.push({fromScreen: screenAt(spans, m.index!), via: `Navigator.${m[1]}(MaterialPageRoute)`, file, line: lineAt(src, m.index!), passesArgument, target: {screen: target}});
    }
    // API calls: <receiver>.get/post/...(path) where path is a known string starting with '/' (after a base URL).
    for (const m of src.matchAll(/\.\s*(get|post|put|patch|delete)\s*(?:<[^>()]*>)?\s*\(/gi)) {
      const before = src.slice(Math.max(0, m.index! - 40), m.index!);
      if (/\b(?:context|Navigator|GoRouter\.of\([^)]*\))\s*$/.test(before)) continue;
      const open = m.index! + m[0].length - 1, close = matchClose(src, open, '(', ')');
      const first = positional(topLevelArgs(src.slice(open + 1, close)))[0] ?? '';
      const inner = /^Uri\.(?:parse|https?)\(([\s\S]*)\)$/.exec(first)?.[1] ?? first;
      const value = stringValue(inner, consts);
      if (value === undefined) continue;
      const path = normalizeApiPath(value);
      if (!path) continue;
      apiCalls.push({method: m[1].toUpperCase() as ApiCall['method'], path, file, line: lineAt(src, m.index!), screen: screenAt(spans, m.index!)});
    }
  }

  // Widgets without a route of their own (tabs, list items, sheets) open routes on behalf of the routed screens that
  // build them: `HomeScreen` builds `FeedTab` builds `PostCard` → a push in PostCard is an edge from HomeScreen's route.
  const usedBy = new Map<string, Set<string>>();
  for (const {src} of sources)
    for (const span of classSpans(src)) {
      const body = src.slice(span.start, span.end);
      for (const m of body.matchAll(/\b(?:const\s+)?([A-Z]\w*)\s*\(/g)) if (m[1] !== span.screen && m[1] !== span.name) usedBy.set(m[1], (usedBy.get(m[1]) ?? new Set()).add(span.screen));
    }
  const byName = new Map(routes.filter(r => r.name).map(r => [r.name!, r.path]));
  const routesOfScreen = (screen: string | null, depth = 0, seen = new Set<string>()): string[] => {
    if (!screen || seen.has(screen)) return [];
    seen.add(screen);
    const own = routes.filter(r => r.screen === screen).map(r => r.path);
    if (own.length || depth >= 4) return own;
    return [...new Set([...(usedBy.get(screen) ?? [])].flatMap(p => routesOfScreen(p, depth + 1, seen)))];
  };
  const edges: NavEdge[] = [];
  for (const e of pendingEdges) {
    let to: string | undefined;
    if (e.target.name !== undefined) to = byName.get(e.target.name);
    else if (e.target.path !== undefined) to = routes.find(r => r.path === e.target.path)?.path ?? routes.find(r => routeMatches(r.path, e.target.path!))?.path ?? (e.target.path.startsWith('/') ? e.target.path : undefined);
    else if (e.target.screen) to = routes.find(r => r.screen === e.target.screen)?.path ?? `screen:${e.target.screen}`;
    if (!to) { unresolved.push({file: e.file, line: e.line, via: e.via, expr: JSON.stringify(e.target).slice(0, 80)}); continue; }
    const {target: _t, ...rest} = e;
    edges.push({...rest, fromRoutes: routesOfScreen(e.fromScreen), toRoute: to});
  }
  if (opts.featureMap?.length) {
    for (const r of routes) { const f = resolveFeaturesForRoute(opts.featureMap, r.path)[0]; if (f) r.feature = f.id; }
    for (const a of apiCalls) { const f = resolveFeaturesForRoute(opts.featureMap, a.path)[0]; if (f) a.feature = f.id; }
  }
  const dedupApi = new Map<string, ApiCall>();
  for (const a of apiCalls) if (!dedupApi.has(`${a.method} ${a.path}`)) dedupApi.set(`${a.method} ${a.path}`, a);
  return {
    routes,
    edges,
    apiCalls: [...dedupApi.values()],
    argumentRoutes: routes.filter(r => r.argumentKind === 'extra' || r.argumentKind === 'both').map(r => r.path),
    paramRoutes: routes.filter(r => r.argumentKind === 'path-param').map(r => r.path),
    unresolved,
  };
}

/** API path shape: strip any base URL prefix and query; parameters as `{param}`; non-paths → undefined. */
export function normalizeApiPath(value: string): string | undefined {
  let v = value.trim().split('?')[0];
  v = v.replace(/^https?:\/\/[^/]+/, '').replace(/^:param(?=\/)/, '');
  if (!v.startsWith('/') || v.length < 2 || /\s/.test(v)) return undefined;
  return v.replace(/:param/g, '{param}').replace(/\/{2,}/g, '/');
}

// ---------------------------------------------------------------------------------------------------------------
// Planner: the nearest known cell that can open each unreached route.
// ---------------------------------------------------------------------------------------------------------------

/** Replay-step equivalent of one navigation hop (find the opener control, maybe scroll, tap). */
export const HOP_COST = 2;

export type KnownCell = {stateId: string; route: string | null; recipeLength?: number; stale?: boolean};
export type UnlockPlan = {
  route: string;
  argument: boolean;
  /** Argument routes must be reached by tapping (a jump cannot build the argument object). */
  mode: 'tap' | 'tap-or-jump';
  opener: {stateId: string; route: string; recipeLength: number; hops: number; cost: number; path: string[]; via: string} | null;
  reason: string;
};

export function planRouteUnlockers(graph: NavGraph, known: KnownCell[], opts: {reached?: string[]; maxHops?: number} = {}): UnlockPlan[] {
  const maxHops = opts.maxHops ?? 4;
  const norm = (r: string | null) => (r ? graph.routes.find(x => routeMatches(x.path, r.replace(/\/\d+(?=\/|$)/g, '/:param')))?.path ?? r : null);
  const reached = new Set([...(opts.reached ?? []), ...known.map(k => k.route)].map(r => norm(r)).filter((r): r is string => !!r));
  // Best known cell per route: shortest recipe, fresh before stale.
  const cellOf = new Map<string, KnownCell & {len: number}>();
  for (const k of known) {
    const r = norm(k.route);
    if (!r) continue;
    const len = (k.recipeLength ?? 10) + (k.stale ? 2 : 0);
    if (!cellOf.has(r) || len < cellOf.get(r)!.len) cellOf.set(r, {...k, len});
  }
  // Reverse adjacency: toRoute → opener routes.
  const into = new Map<string, {from: string; via: string}[]>();
  for (const e of graph.edges) for (const from of e.fromRoutes) into.set(e.toRoute, [...(into.get(e.toRoute) ?? []), {from, via: e.via}]);
  const argument = new Set(graph.argumentRoutes);
  const plans: UnlockPlan[] = [];
  for (const r of graph.routes) {
    if (reached.has(r.path)) continue;
    const isArg = argument.has(r.path);
    // BFS backwards from the target over the nav graph to every known route within maxHops.
    const seen = new Map<string, {hops: number; next: string; via: string}>([[r.path, {hops: 0, next: '', via: ''}]]);
    const queue = [r.path];
    let best: UnlockPlan['opener'] = null;
    while (queue.length) {
      const cur = queue.shift()!;
      const h = seen.get(cur)!.hops;
      if (h >= maxHops) continue;
      for (const {from, via} of into.get(cur) ?? []) {
        if (seen.has(from)) continue;
        seen.set(from, {hops: h + 1, next: cur, via});
        const cell = cellOf.get(from);
        // The nearest known cell on each path: never route through a known screen to reach another one.
        if (!cell) { queue.push(from); continue; }
        {
          const path: string[] = [from];
          for (let x = from; x !== r.path;) { x = seen.get(x)!.next; path.push(x); }
          const cost = cell.len + HOP_COST * (h + 1);
          if (!best || cost < best.cost) best = {stateId: cell.stateId, route: from, recipeLength: cell.recipeLength ?? 10, hops: h + 1, cost, path, via: seen.get(from)!.via};
        }
      }
    }
    plans.push({route: r.path, argument: isArg, mode: isArg ? 'tap' : 'tap-or-jump', opener: best,
      reason: best ? `open from ${best.route} (${best.hops} hop${best.hops > 1 ? 's' : ''}, recipe ${best.recipeLength} steps)`
        : into.has(r.path) ? `no known cell within ${maxHops} hops of an opener` : 'no screen in the source opens this route'});
  }
  return plans.sort((a, b) => (a.opener?.cost ?? Infinity) - (b.opener?.cost ?? Infinity) || a.route.localeCompare(b.route));
}

// ---------------------------------------------------------------------------------------------------------------
// Account-role slots and field inputs (data).
// ---------------------------------------------------------------------------------------------------------------

export type RoleSlotId = 'userA' | 'userB' | 'admin' | 'vendor' | 'creator';
export type RoleSlot = {
  slot: RoleSlotId;
  /** Key in the environment's `accounts` map; null = no account role exists yet (needs a declared set-up). */
  accountRole: 'userA' | 'userB' | 'admin' | 'creator' | null;
  /** All slots use synthetic accounts on synthetic lanes only. */
  synthetic: true;
  description: string;
  /** Route prefixes this slot unlocks beyond a normal signed-in user (`*` wildcard). */
  routePrefixes: string[];
};

export const ROLE_SLOTS: readonly RoleSlot[] = [
  {slot: 'userA', accountRole: 'userA', synthetic: true, description: 'Default signed-in buyer/viewer.', routePrefixes: ['/*']},
  {slot: 'userB', accountRole: 'userB', synthetic: true, description: 'Second user: the other side of chats, follows, gifts and orders.', routePrefixes: ['/chat*', '/messages*', '/profile/*', '/user/*']},
  {slot: 'admin', accountRole: 'admin', synthetic: true, description: 'Admin portal and moderation.', routePrefixes: ['/admin*', '/moderation*']},
  {slot: 'vendor', accountRole: null, synthetic: true, description: 'Seller with a synthetic shop, products and incoming orders (needs a declared set-up).', routePrefixes: ['/seller*', '/vendor*', '/shop/manage*', '/orders/incoming*']},
  {slot: 'creator', accountRole: 'creator', synthetic: true, description: 'Creator with live, reels and earnings screens.', routePrefixes: ['/live/host*', '/go-live*', '/creator*', '/earnings*', '/reels/upload*']},
];

/** Slots that unlock a route (most specific first); every route is at least reachable as userA. */
export function rolesForRoute(route: string, slots: readonly RoleSlot[] = ROLE_SLOTS): RoleSlotId[] {
  const hit = (p: string) => (p.endsWith('*') ? route.startsWith(p.slice(0, -1)) : route === p);
  const specific = slots.filter(s => s.slot !== 'userA' && s.routePrefixes.some(hit)).map(s => s.slot);
  return specific.length ? specific : ['userA'];
}

export const FIELD_TYPES = ['email', 'phone', 'password', 'otp', 'name', 'username', 'number', 'amount', 'age', 'date', 'search', 'url', 'address', 'message', 'text'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/**
 * Valid and edge inputs per field type. All synthetic; Nepali digits (०–९) appear wherever digits are accepted
 * (the target feature maps require them for phone, age and OTP fields). Passwords are synthetic test values, never accounts.
 */
export const FIELD_INPUTS: Readonly<Record<FieldType, {valid: readonly string[]; edge: readonly string[]}>> = {
  email: {valid: ['ta.user.a@example.test', 'first.last+tag@example.test'], edge: ['', ' ', 'no-at-sign', 'a@b', 'ta.user.a@example.test ', 'TA.USER.A@EXAMPLE.TEST', `${'x'.repeat(64)}@example.test`, 'ü@example.test']},
  phone: {valid: ['9800000001', '९८०००००००१', '+977 9800000001'], edge: ['', '0', '98000', '980000000123456', '98-0000-0001', 'abc', '००००००००००']},
  password: {valid: ['Synthetic#Pass1', 'Another$Pass22'], edge: ['', 'short', 'alllowercase1!', 'ALLUPPERCASE1!', 'NoDigits!!', 'NoSpecial123', ' Leading space1!', 'x'.repeat(129)]},
  otp: {valid: ['123456', '१२३४५६'], edge: ['', '12345', '1234567', 'abcdef', '12 34 56', '000000']},
  name: {valid: ['Asha Gurung', 'राम बहादुर'], edge: ['', ' ', 'A', 'x'.repeat(256), 'O\'Brien', '<b>bold</b>', '😀😀', 'مرحبا']},
  username: {valid: ['ta_user_b', 'tauser01'], edge: ['', 'a', 'has space', 'UPPER', 'x'.repeat(40), 'dots..dots', '@handle']},
  number: {valid: ['1', '42', '४२'], edge: ['', '0', '-1', '1.5', '1,000', '99999999999', 'e', '००']},
  amount: {valid: ['100', '1500.50'], edge: ['', '0', '-100', '0.001', '1,00,000', '999999999', '100.', 'NaN']},
  age: {valid: ['25', '२५'], edge: ['', '0', '12', '17', '18', '120', '-5', '2.5']},
  date: {valid: ['2000-01-31', '31/01/2000'], edge: ['', '2000-02-30', '1899-12-31', '2100-01-01', '31-31-2000', 'yesterday']},
  search: {valid: ['momo', 'tea', 'कपडा'], edge: ['', ' ', '%', '"quoted"', 'x'.repeat(200), '*', "' OR 1=1 --"]},
  url: {valid: ['https://example.test/page'], edge: ['', 'example', 'http://', 'javascript:alert(1)', 'https://example.test/' + 'a'.repeat(300)]},
  address: {valid: ['Ward 4, Lakeside, Pokhara', 'Baneshwor, Kathmandu'], edge: ['', ' ', 'x'.repeat(300), '#$%^&*', 'line1\nline2']},
  message: {valid: ['Hello from the synthetic test account', 'नमस्ते'], edge: ['', ' ', 'x'.repeat(2000), '😀', '<script>x</script>', '\n\n']},
  text: {valid: ['synthetic text'], edge: ['', ' ', 'x'.repeat(500), '😀', 'مرحبا']},
};

/** Classify a text field from its label/hint (and obscured flag). */
export function fieldTypeOf(labelOrHint: string, opts: {obscured?: boolean} = {}): FieldType {
  const s = labelOrHint.toLowerCase();
  if (opts.obscured || /pass(word|code)|pin\b/.test(s)) return 'password';
  if (/e-?mail/.test(s)) return 'email';
  if (/otp|verification code|one[- ]time|\bcode\b/.test(s)) return 'otp';
  if (/phone|mobile|contact number/.test(s)) return 'phone';
  if (/user ?name|handle/.test(s)) return 'username';
  if (/\bage\b/.test(s)) return 'age';
  if (/date|birthday|dob/.test(s)) return 'date';
  if (/amount|price|rs\.?|npr|total|budget/.test(s)) return 'amount';
  if (/qty|quantity|number|count/.test(s)) return 'number';
  if (/search|find/.test(s)) return 'search';
  if (/url|link|website/.test(s)) return 'url';
  if (/address|street|city|ward/.test(s)) return 'address';
  if (/message|comment|reply|bio|caption/.test(s)) return 'message';
  if (/name/.test(s)) return 'name';
  return 'text';
}

import fs from 'node:fs';
import path from 'node:path';
import {isLoopbackHost, projectV2Schema} from '../../contracts/src/index.ts';
import {detectStack} from './commands/init.ts';

/**
 * M9 `testingagent init --quick`: scaffold a v2 project from a RUNNING local app in minutes. Loopback origins only;
 * GET requests only (same-origin crawl, health and OpenAPI discovery); safe defaults (no mutating HTTP, no fuzz, report-
 * only repairs, no accounts). The Feature Map skeleton groups discovered UI routes and API paths by first path segment.
 */
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'project';
const HEALTH = ['/healthz', '/health', '/api/health', '/api/healthz', '/status'];
const OPENAPI = ['/openapi.json', '/api/schema/', '/swagger.json', '/api/openapi.json', '/v3/api-docs'];

async function get(url: string, timeoutMs = 5000) {
  try {
    const r = await fetch(url, {redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: {accept: 'text/html,application/json'}});
    return {status: r.status, type: r.headers.get('content-type') ?? '', text: r.status < 400 ? (await r.text()).slice(0, 2_000_000) : ''};
  } catch {
    return {status: 0, type: '', text: ''};
  }
}

/** Same-origin links from HTML (href only; no scripts executed). */
export function extractLinks(html: string, base: URL): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/\bhref\s*=\s*["']([^"'#]+)["']/gi)) {
    try {
      const u = new URL(m[1], base);
      if (u.origin === base.origin && !/\.(css|js|png|jpe?g|svg|ico|gif|webp|woff2?|map)$/i.test(u.pathname)) out.add(u.pathname);
    } catch {}
  }
  return [...out];
}

/** Group UI routes and API paths into user-facing feature skeletons by their first meaningful path segment. */
export function featureSkeleton(routes: string[], apiPaths: string[]) {
  const key = (p: string) => p.split('/').filter(Boolean).filter(s => !/^(api|v\d+)$/.test(s))[0] ?? 'home';
  const groups = new Map<string, {routes: Set<string>; api: Set<string>}>();
  const add = (k: string, kind: 'routes' | 'api', v: string) => {
    const g = groups.get(k) ?? {routes: new Set(), api: new Set()};
    g[kind].add(v);
    groups.set(k, g);
  };
  for (const r of routes) add(key(r), 'routes', r.replace(/\/\d+(?=\/|$)/g, '/*').replace(/\/\*$/, '*'));
  for (const a of apiPaths) add(key(a), 'api', a.replace(/\{[^}]+\}.*$/, '').replace(/\/$/, '') + '/*');
  return [...groups.entries()].filter(([, g]) => g.routes.size).slice(0, 20).map(([k, g]) => ({
    id: slug(k), name: k === 'home' ? 'Home' : k[0].toUpperCase() + k.slice(1).replace(/[-_]/g, ' '),
    summary: `Auto-discovered by init --quick: ${g.routes.size} route(s), ${g.api.size} API prefix(es). Review and rename.`,
    area: 'general', routes: [...g.routes].slice(0, 40), apiPrefixes: [...g.api].slice(0, 20), keyControls: [], brdRuleIds: [], missionIds: [],
  }));
}

export async function quickScaffold(opts: {url: string; name?: string; repo?: string; openapi?: string; maxPages?: number}) {
  const t0 = Date.now();
  const base = new URL(opts.url);
  if (!isLoopbackHost(base.hostname) || !['http:', 'https:'].includes(base.protocol)) throw Error('init --quick only scaffolds loopback (local) apps');
  const origin = base.origin;
  const name = slug(opts.name ?? base.hostname + '-' + (base.port || 'app'));
  // Same-origin BFS crawl (GET only, bounded).
  const seen = new Set<string>(), queue = [base.pathname || '/'], routes: string[] = [];
  while (queue.length && routes.length < (opts.maxPages ?? 25)) {
    const p = queue.shift()!;
    if (seen.has(p)) continue;
    seen.add(p);
    const r = await get(origin + p);
    if (r.status >= 200 && r.status < 400 && /html/.test(r.type)) {
      routes.push(p);
      for (const l of extractLinks(r.text, new URL(origin + p))) if (!seen.has(l) && !/logout|signout|delete/i.test(l)) queue.push(l);
    }
  }
  let healthPath: string | undefined;
  for (const h of HEALTH) if ((await get(origin + h)).status === 200) { healthPath = h; break; }
  let schemaPath: string | undefined, apiPaths: string[] = [];
  const candidates = opts.openapi ? [opts.openapi] : OPENAPI;
  for (const c of candidates) {
    let text = '';
    if (/^https?:/.test(c)) {
      const u = new URL(c);
      if (u.origin !== origin) throw Error('--openapi must be served by the same loopback origin');
      text = (await get(c)).text;
      if (text) schemaPath = u.pathname;
    } else if (c.startsWith('/')) {
      text = (await get(origin + c)).text;
      if (text) schemaPath = c;
    }
    try {
      const doc = JSON.parse(text);
      if (doc?.openapi || doc?.swagger) {
        apiPaths = Object.keys(doc.paths ?? {});
        break;
      }
    } catch {}
    schemaPath = undefined;
  }
  const stack = opts.repo ? detectStack(path.resolve(opts.repo)) : {tags: [] as string[], notes: [] as string[]};
  const featureMap = featureSkeleton(routes, apiPaths);
  const manifest = {
    schemaVersion: 2, name, requirements: `Scaffolded by testingagent init --quick from ${origin} on ${new Date().toISOString().slice(0, 10)}. Review targets, Feature Map and safety before scheduling.`,
    repos: opts.repo ? [{id: slug(path.basename(path.resolve(opts.repo))), workspace: 'workspace', path: '.'}] : [],
    environments: [{name: 'local', kind: 'local', origin, ...(healthPath ? {healthPath} : {}),
      safety: {allowMutatingHttp: false, allowFuzz: false, allowRace: false, allowLoad: false, allowFaultInjection: false, allowClearState: false, allowedRepairPolicies: ['report'], maxRequestsPerMinute: 120, requireCanaryAccounts: false}}],
    targets: [
      ...(routes.length ? [{kind: 'web', id: 'web', environment: 'local', basePath: '/', routeSeeds: routes, viewports: ['web-desktop', 'web-mobile']}] : []),
      ...(schemaPath ? [{kind: 'api', id: 'api', environment: 'local', schemaPath}] : []),
    ],
    ...(featureMap.length ? {featureMap} : {}),
    stackTags: stack.tags, suppressions: [],
  };
  const parsed = projectV2Schema.safeParse(manifest);
  if (!parsed.success) throw Error('Scaffolded manifest failed validation: ' + parsed.error.message.slice(0, 400));
  return {manifest, routes, healthPath: healthPath ?? null, schemaPath: schemaPath ?? null, apiOperations: apiPaths.length, features: featureMap.length,
    notes: [...stack.notes, ...(healthPath ? [] : ['No health endpoint found; the scheduler will not precheck availability.']),
      ...(schemaPath ? [] : ['No OpenAPI document found; pass --openapi <path> if the API publishes one.'])], elapsedMs: Date.now() - t0};
}

export function writeManifest(root: string, manifest: {name: string}, force = false) {
  const out = path.join(root, 'targets', manifest.name, 'project.json');
  if (fs.existsSync(out) && !force) throw Error(`${out} exists; pass --force to overwrite`);
  fs.mkdirSync(path.dirname(out), {recursive: true});
  fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
  return out;
}

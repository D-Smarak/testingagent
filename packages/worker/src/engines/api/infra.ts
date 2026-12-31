import crypto from 'node:crypto';
import type {EngineContext} from '../types.ts';
import {apiSetup, finish} from './common.ts';
import {loginPath} from './auth.ts';
import {loginAbuse} from './security/limits.ts';
import {readRepoFile, resolveRepo} from './repos.ts';

const isHtml = (r: {headers: Record<string, string>; text: string}) => /html/i.test(r.headers['content-type'] ?? '') || /^\s*<(!doctype|html)/i.test(r.text);

/** Origins no app should trust: a stranger, a sandboxed page, and addresses that only begin like the app's own. */
export function foreignOrigins(...own: (string | string[])[]): string[] {
  const alike = own.flat().filter(o => /^https?:/.test(o ?? '')).map(o => { const u = new URL(o); return `${u.protocol}//${u.hostname}.testingagent.invalid${u.port ? ':' + u.port : ''}`; });
  return [...new Set(['https://evil.testingagent.invalid', 'null', ...alike])].slice(0, 6);
}

/** Django / nginx / MinIO hardening probes. Mutating probes only where policy allows and never in production. */
export async function infraSecurity(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {env, target, client, dir, assertions, pass, fail} = apiSetup(job, signal, ctx);
  const probe = (location: string, defectClass: string) => ({surface: 'infra' as const, location, deviceProfile: 'any', defectClass});
  const check = (location: string, cls: string, bad: boolean, severity: 'P0' | 'P1' | 'P2' | 'P3', signature: string, title: string) =>
    bad ? fail(probe(location, cls), severity, signature, title) : pass(probe(location, cls));
  const report: any = {};
  const adminBase = target.adminBasePath ?? '/superadmin/';

  const nf = await client.request('GET', '/api/v1/__testingagent_probe_404__/');
  check('/api/v1/<missing>', 'django-debug', /You're seeing this error because you have|DEBUG = True/.test(nf.text), 'P0', 'debug page', 'Django DEBUG error page is exposed');
  const silk = await client.request('GET', '/silk/');
  check('/silk/', 'silk-exposed', silk.status === 200 && /silk/i.test(silk.text), 'P1', 'silk 200', 'django-silk profiler is reachable');
  const allowed = new Map<string, string>((target.publicApiDocs ?? []).map((d: any) => [d.path, d.reason]));
  report.apiDocs = {};
  for (const p of new Set(['/docs/', '/schema/', '/api/docs/', '/api/schema/', '/docs', '/redoc', '/swagger', '/openapi.json', target.schemaPath as string])) {
    const r = await client.request('GET', p);
    // A web app often answers every address with its start page, so an HTML answer must also look like documentation.
    const open = r.status === 200 && (!isHtml(r) || /swagger|redoc|openapi/i.test(r.text));
    report.apiDocs[p] = {status: r.status, open, ...(open && allowed.has(p) ? {allowed: allowed.get(p)} : {})};
    check(p, 'api-docs-exposed', open && !allowed.has(p), env.kind === 'production' ? 'P2' : 'P3', 'publicly reachable', `API documentation ${p} is reachable without authentication`);
  }

  const login = loginPath(target.auth);
  const origins = foreignOrigins(client.origin, (job.project.environments ?? []).map((e: any) => e.origin));
  report.cors = [];
  let trusted: {origin: string; acao: string} | undefined;
  for (const origin of origins) {
    const cors = await client.request('GET', login ?? target.schemaPath, {headers: {origin}});
    const acao = cors.headers['access-control-allow-origin'], acac = cors.headers['access-control-allow-credentials'];
    report.cors.push({origin, acao: acao ?? null, acac: acac ?? null});
    if ((acao === origin || acao === '*') && acac === 'true') trusted ??= {origin, acao};
  }
  check('/api/v1/*', 'cors-credentials', Boolean(trusted), 'P1', `ACAO ${trusted?.acao}`, trusted?.origin === origins[0] ? 'CORS reflects an arbitrary origin with credentials' : `CORS trusts the foreign origin ${trusted?.origin} with credentials`);

  report.notChecked = [];
  for (const p of new Set([adminBase, target.schemaPath as string])) {
    const r = await client.request('GET', p);
    report[p] = {status: r.status};
    // The headers of an error page for an address that does not exist say nothing about the app.
    if (r.status === 404) { report.notChecked.push(`${p}: no such page, headers not judged`); continue; }
    for (const [h, cls] of [['strict-transport-security', 'missing-hsts'], ['x-content-type-options', 'missing-nosniff'], ['referrer-policy', 'missing-referrer-policy']] as const) {
      // Browsers ignore this header over plain HTTP, so only an HTTPS address can be judged.
      if (cls === 'missing-hsts' && !client.origin.startsWith('https:')) { report.notChecked.push(`${p}: ${h} needs HTTPS`); continue; }
      check(p, cls, !r.headers[h], 'P3', h, `${p} lacks the ${h} header`);
    }
    if (/json|yaml/i.test(r.headers['content-type'] ?? '')) report.notChecked.push(`${p}: data, not a page, so framing was not judged`);
    else check(p, 'missing-frame-protection', !r.headers['x-frame-options'] && !/frame-ancestors/.test(r.headers['content-security-policy'] ?? ''), 'P3', 'x-frame-options', `${p} can be framed (no X-Frame-Options or frame-ancestors)`);
  }

  Object.assign(report, await loginAbuse({client, target, job, assertions, pass, fail}, env.kind, 'infra'));

  const storage = target.storagePath ?? '/media/';
  const list = await client.request('GET', storage + '?list-type=2');
  report.storage = {path: storage, list: list.status};
  check(storage, 'storage-public-listing', list.status === 200 && /<ListBucketResult/.test(list.text), 'P1', 'anonymous ListObjects', 'Media bucket can be listed anonymously');
  if (client.mutatingAllowed && env.kind !== 'production') {
    const put = await client.request('PUT', `${storage}testingagent-probe-${crypto.randomUUID().slice(0, 8)}.txt`, {body: 'probe', headers: {'content-type': 'text/plain'}});
    report.anonymousPut = put.status;
    check(storage, 'storage-anonymous-write', put.status >= 200 && put.status < 300, 'P0', `anonymous PUT ${put.status}`, 'Anonymous users can write to the media bucket');
  }

  const html = await client.request('GET', adminBase);
  const scripts = [...html.text.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map(m => m[1]).slice(0, 5);
  let maps = 0;
  for (const s of scripts) {
    const scriptPath = new URL(s, client.origin + adminBase).pathname;
    const js = await client.request('GET', scriptPath);
    const m = js.text.match(/\/\/# sourceMappingURL=(\S+)/);
    if (m && !m[1].startsWith('data:') && (await client.request('GET', new URL(m[1], client.origin + scriptPath).pathname)).status === 200) maps++;
  }
  report.sourceMaps = maps;
  check(adminBase, 'sourcemaps-exposed', maps > 0, 'P3', 'source maps served', 'Admin JavaScript source maps are publicly served');

  if (target.composeRepo) {
    const file = target.composeFile ?? 'docker-compose.dev.yaml';
    const compose = readRepoFile(resolveRepo(job, target.composeRepo), file);
    const open = [...compose.matchAll(/^\s*-\s*"?\$\{[A-Z_]+:-\d+\}:\d+"?\s*$/gm)].map(m => m[0].trim());
    report.allInterfacePorts = open;
    check('compose ' + file, 'service-exposed-all-interfaces', open.length > 0, 'P2', 'default all-interface binding', `Compose publishes ${open.length} port(s) on all interfaces by default`);
  }
  return finish(dir, 'infra-report.json', report, client, assertions, 'Infrastructure security probes', {target: target.id, notChecked: report.notChecked});
}

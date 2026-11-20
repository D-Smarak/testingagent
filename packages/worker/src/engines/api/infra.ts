import crypto from 'node:crypto';
import type {EngineContext} from '../types.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import {apiSetup, finish} from './common.ts';
import {loginPath, loginRequest} from './auth.ts';
import {readRepoFile, resolveRepo} from './repos.ts';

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
  for (const p of ['/docs/', '/schema/', '/api/docs/', '/api/schema/']) {
    const r = await client.request('GET', p);
    check(p, 'api-docs-exposed', r.status === 200, env.kind === 'production' ? 'P2' : 'P3', 'publicly reachable', `API documentation ${p} is reachable without authentication`);
  }

  const login = loginPath(target.auth);
  const cors = await client.request('GET', login ?? target.schemaPath, {headers: {origin: 'https://evil.testingagent.invalid'}});
  const acao = cors.headers['access-control-allow-origin'], acac = cors.headers['access-control-allow-credentials'];
  report.cors = {acao: acao ?? null, acac: acac ?? null};
  check('/api/v1/*', 'cors-credentials', (acao === 'https://evil.testingagent.invalid' || acao === '*') && acac === 'true', 'P1', `ACAO ${acao}`, 'CORS reflects an arbitrary origin with credentials');

  for (const p of [adminBase, '/api/schema/']) {
    const r = await client.request('GET', p);
    report[p] = {status: r.status};
    for (const [h, cls] of [['strict-transport-security', 'missing-hsts'], ['x-content-type-options', 'missing-nosniff'], ['referrer-policy', 'missing-referrer-policy']] as const)
      check(p, cls, !r.headers[h], 'P3', h, `${p} lacks the ${h} header`);
    check(p, 'missing-frame-protection', !r.headers['x-frame-options'] && !/frame-ancestors/.test(r.headers['content-security-policy'] ?? ''), 'P3', 'x-frame-options', `${p} can be framed (no X-Frame-Options or frame-ancestors)`);
  }

  // User enumeration: an unknown account and a known account with a wrong password must look identical.
  const {found} = login ? await resolveAccounts(job, ['userA', 'bruteforce']) : {found: {} as Record<string, any>};
  const signin = (email: string, password: string) => loginRequest(client, target.auth!, {email, password});
  const loginLoc = 'POST ' + (login ?? '<no login recipe>');
  if (!login) report.loginProbes = 'skipped: the api target declares no login recipe';
  if (found.userA) {
    const unknown = await signin(`ta-unknown-${crypto.randomUUID().slice(0, 8)}@testingagent.invalid`, 'wrong-' + crypto.randomUUID());
    const known = await signin(found.userA.email, 'wrong-' + crypto.randomUUID());
    report.enumeration = {unknown: unknown.status, knownWrongPassword: known.status};
    check(loginLoc, 'user-enumeration', unknown.status !== known.status, 'P3', `${unknown.status} vs ${known.status}`,
      `Sign-in reveals whether an account exists (${unknown.status} for unknown vs ${known.status} for a wrong password)`);
  }
  // Login throttling, only against the dedicated throwaway account and never in production.
  if (found.bruteforce && env.kind !== 'production') {
    const statuses: number[] = [];
    // Long random wrong passwords, so every attempt reaches authentication instead of failing length validation.
    for (let i = 0; i < 12; i++) statuses.push((await signin(found.bruteforce.email, 'wrong-' + crypto.randomBytes(16).toString('hex'))).status);
    report.bruteforce = statuses;
    const authAttempts = statuses.filter(x => x === 401 || x === 403 || x === 429).length;
    report.bruteforceAuthAttempts = authAttempts;
    if (authAttempts < 10) assertions.push({probe: probe(loginLoc, 'no-login-rate-limit'), status: 'blocked', title: 'Throttling probe inconclusive: attempts did not reach authentication'});
    else check(loginLoc, 'no-login-rate-limit', !statuses.includes(429), 'P2', 'no throttling after 12 failures', 'Repeated failed logins are not throttled');
  }

  const list = await client.request('GET', '/media/?list-type=2');
  check('/media/', 'storage-public-listing', list.status === 200 && /<ListBucketResult/.test(list.text), 'P1', 'anonymous ListObjects', 'Media bucket can be listed anonymously');
  if (client.mutatingAllowed && env.kind !== 'production') {
    const put = await client.request('PUT', `/media/testingagent-probe-${crypto.randomUUID().slice(0, 8)}.txt`, {body: 'probe', headers: {'content-type': 'text/plain'}});
    report.anonymousPut = put.status;
    check('/media/', 'storage-anonymous-write', put.status >= 200 && put.status < 300, 'P0', `anonymous PUT ${put.status}`, 'Anonymous users can write to the media bucket');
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
  return finish(dir, 'infra-report.json', report, client, assertions, 'Infrastructure security probes', {target: target.id});
}

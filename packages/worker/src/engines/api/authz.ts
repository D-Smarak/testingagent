import type {EngineContext} from '../types.ts';
import {apiSetup, conclusive, finish, initialLiveOperations, tokens, tryRequest} from './common.ts';
import {objectAccess} from './object-access.ts';
import {placeholderPath} from './openapi.ts';

export {listItems} from './object-access.ts';

/** What one answer to a role that must be refused proves. A 400, 404 or 422 came from something other than an access check. */
export function refusalVerdict(status: number, probe: {write: boolean; placeholder: boolean}): 'passed' | 'failed' | 'blocked' {
  if (!conclusive(status)) return 'blocked';
  if (status < 300) return 'failed';
  if (status === 401 || status === 403) return 'passed';
  return probe.write || probe.placeholder || status === 422 ? 'blocked' : 'passed';
}

/** 4-role AuthN/AuthZ matrix plus configured IDOR probes. GET-only except explicit local mutation probes. */
export async function apiAuthz(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {env, target, client, dir, assertions, pass, fail, block} = apiSetup(job, signal, ctx);
  const {ops, spec} = await initialLiveOperations(client, target.schemaPath, {undeclaredSecurity: target.undeclaredSecurity});
  const adminPrefixes: string[] = target.adminPathPrefixes ?? [];
  const ADMIN = {test: (p: string) => adminPrefixes.some(prefix => p.startsWith(prefix))};
  const {tokens: t, missing} = await tokens(job, client, [...new Set(['userA', 'userB', 'admin',
    ...(target.accessRules ?? []).map((r: any) => r.role), ...(target.idor ?? []).flatMap((i: any) => [i.owner ?? 'userA', ...(i.lister ? [i.lister] : []), ...(i.others?.length ? i.others : [i.other ?? 'userB'])])])]);
  const limit = Number(job.input?.maxOperations ?? 400);
  const candidates = ops.filter(o => o.method === 'GET' && !o.params.length).slice(0, limit);
  const report: any = {operations: candidates.length, undeclaredSecurity: target.undeclaredSecurity ?? 'public', undeclaredOperations: candidates.filter(o => !o.securityDeclared).length, missingAccounts: missing, matrix: []};
  for (const op of candidates) {
    const loc = `GET ${op.path}`;
    const row: any = {op: loc, public: op.public, securityDeclared: op.securityDeclared};
    const anon = await tryRequest(client, 'GET', op.path, {identity: 'anon'});
    row.anon = anon.status;
    if (anon.status >= 500) fail({surface: 'api', location: loc, deviceProfile: 'anon', defectClass: 'http-5xx'}, 'P1', `${loc} ${anon.status}`, `${loc} returns ${anon.status} to anonymous callers`);
    if (!op.public) {
      const probe = {surface: 'api' as const, location: loc, deviceProfile: 'anon', defectClass: 'authn-missing'};
      if (!conclusive(anon.status)) block(probe, `Inconclusive: anonymous request answered ${anon.status || 'transport error'}`);
      else if (anon.status < 300) fail(probe, ADMIN.test(op.path) ? 'P0' : 'P1', 'anonymous 2xx', op.securityDeclared
        ? `${loc} answers anonymous requests although the schema requires authentication`
        : `${loc} answers anonymous requests; the schema declares no anonymous access (target treats undeclared security as protected)`);
      else pass(probe);
    }
    if (ADMIN.test(op.path) && t.userA) {
      const r = await tryRequest(client, 'GET', op.path, {token: t.userA, identity: 'userA'});
      row.userA = r.status;
      const probe = {surface: 'api' as const, location: loc, deviceProfile: 'userA', defectClass: 'authz-admin-exposed'};
      if (!conclusive(r.status)) block(probe, `Inconclusive: regular user request answered ${r.status || 'transport error'}`);
      else if (r.status < 300) fail(probe, 'P0', 'regular user 2xx', `Regular user can read admin endpoint ${loc}`);
      else pass(probe);
    }
    if (ADMIN.test(op.path) && t.admin) {
      const r = await tryRequest(client, 'GET', op.path, {token: t.admin, identity: 'admin'});
      row.admin = r.status;
      if (r.status >= 500) fail({surface: 'api', location: loc, deviceProfile: 'admin', defectClass: 'http-5xx'}, 'P1', `${loc} ${r.status}`, `${loc} returns ${r.status} to an admin`);
      const probe = {surface: 'api' as const, location: loc, deviceProfile: 'admin', defectClass: 'authz-admin-denied'};
      if (!conclusive(r.status)) block(probe, `Inconclusive: admin request answered ${r.status || 'transport error'}`);
      else if ([401, 403].includes(r.status)) fail(probe, 'P2', `admin ${r.status}`, `Admin is denied ${loc}`);
      else pass(probe);
    }
    report.matrix.push(row);
  }
  // Object ownership: real ids from the owner's listing, tried by accounts that must be refused.
  report.objectAccess = await objectAccess({env, target, client, assertions, pass, fail, block}, ops, t);
  // Declared refusals: each role is tried on every operation it must not reach.
  report.accessRules = [];
  for (const rule of target.accessRules ?? []) {
    if (!t[rule.role]) { block({surface: 'api', location: `access rule for ${rule.role}`, deviceProfile: rule.role, defectClass: 'authz-role-not-refused'}, `Not tried: no session for ${rule.role}, which an access rule names`); continue; }
    const under = (path: string, prefixes: string[]) => prefixes.some(p => path === p || path.startsWith(p.endsWith('/') ? p : p + '/'));
    const writes = rule.writes && client.mutatingAllowed && env.kind !== 'production';
    for (const op of ops.filter(o => !o.public && under(o.path, rule.refused) && !under(o.path, rule.except ?? []) && (o.method === 'GET' || writes))) {
      const loc = `${op.method} ${op.path}`, write = op.method !== 'GET';
      const r = await tryRequest(client, op.method, placeholderPath(spec, op.method, op.path), {token: t[rule.role], identity: rule.role, ...(write && op.method !== 'DELETE' ? {body: {}} : {})});
      const probe = {surface: 'api' as const, location: loc, deviceProfile: rule.role, defectClass: 'authz-role-not-refused'};
      const verdict = refusalVerdict(r.status, {write, placeholder: op.params.length > 0});
      report.accessRules.push({role: rule.role, op: loc, status: r.status, verdict});
      if (r.status >= 500) fail({...probe, defectClass: 'http-5xx'}, 'P1', `${loc} ${r.status}`, `${loc} returns ${r.status} to ${rule.role}`);
      if (verdict === 'failed') fail(probe, ADMIN.test(op.path) ? 'P0' : 'P1', `${rule.role} 2xx`, `${rule.role} is not refused at ${loc} (${r.status})`);
      else if (verdict === 'blocked') block(probe, `Inconclusive: ${rule.role} got ${r.status || 'a transport error'} instead of a refusal`);
      else pass(probe);
    }
  }
  // An account the environment declares but that cannot sign in leaves its checks undone; that is never a clean pass.
  const unusable = missing.filter(m => env.config.accounts?.[m.split(' ')[0]]);
  for (const m of unusable) block({surface: 'api', location: 'SIGN-IN', deviceProfile: m.split(' ')[0], defectClass: 'authz-account-unusable'}, `Checks for this account did not run: ${m}`);
  const untried: string[] = report.objectAccess.filter((o: any) => o.verdict === 'skipped').map((o: any) => o.op.slice(4));
  const blocked = Object.keys(t).length === 0 ? `No test accounts available (${missing.join(', ')}); only anonymous checks ran` : undefined;
  const result = await finish(dir, 'authz-report.json', report, client, assertions, 'AuthN/AuthZ matrix' + (untried.length ? ` (not tried, the test data has no such record: ${untried.join(', ')})` : ''), {target: target.id, roles: Object.keys(t), missingAccounts: missing}, blocked && !assertions.length ? blocked : undefined);
  return unusable.length && result.status === 'passed' ? {...result, status: 'blocked' as const, summary: `${result.summary}; not complete: ${unusable.join(', ')}`} : result;
}

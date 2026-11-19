import type {EngineContext} from '../types.ts';
import {apiSetup, finish, liveOperations, tokens} from './common.ts';

const ADMIN = /^\/api\/v1\/administrator\//;

/** 4-role AuthN/AuthZ matrix plus configured IDOR probes. GET-only except explicit local mutation probes. */
export async function apiAuthz(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {env, target, client, dir, assertions, pass, fail} = apiSetup(job, signal, ctx);
  const {ops} = await liveOperations(client, target.schemaPath);
  const {tokens: t, missing} = await tokens(job, client, ['userA', 'userB', 'admin']);
  const limit = Number(job.input?.maxOperations ?? 400);
  const candidates = ops.filter(o => o.method === 'GET' && !o.params.length).slice(0, limit);
  const report: any = {operations: candidates.length, missingAccounts: missing, matrix: []};
  for (const op of candidates) {
    const loc = `GET ${op.path}`;
    const row: any = {op: loc, public: op.public};
    const anon = await client.request('GET', op.path, {identity: 'anon'});
    row.anon = anon.status;
    if (anon.status >= 500) fail({surface: 'api', location: loc, deviceProfile: 'anon', defectClass: 'http-5xx'}, 'P1', `${loc} ${anon.status}`, `${loc} returns ${anon.status} to anonymous callers`);
    if (!op.public) {
      const probe = {surface: 'api' as const, location: loc, deviceProfile: 'anon', defectClass: 'authn-missing'};
      if (anon.status < 300) fail(probe, ADMIN.test(op.path) ? 'P0' : 'P1', 'anonymous 2xx', `${loc} answers anonymous requests although the schema requires authentication`);
      else pass(probe);
    }
    if (ADMIN.test(op.path) && t.userA) {
      const r = await client.request('GET', op.path, {token: t.userA, identity: 'userA'});
      row.userA = r.status;
      const probe = {surface: 'api' as const, location: loc, deviceProfile: 'userA', defectClass: 'authz-admin-exposed'};
      if (r.status < 300) fail(probe, 'P0', 'regular user 2xx', `Regular user can read admin endpoint ${loc}`);
      else pass(probe);
    }
    if (ADMIN.test(op.path) && t.admin) {
      const r = await client.request('GET', op.path, {token: t.admin, identity: 'admin'});
      row.admin = r.status;
      if (r.status >= 500) fail({surface: 'api', location: loc, deviceProfile: 'admin', defectClass: 'http-5xx'}, 'P1', `${loc} ${r.status}`, `${loc} returns ${r.status} to an admin`);
      const probe = {surface: 'api' as const, location: loc, deviceProfile: 'admin', defectClass: 'authz-admin-denied'};
      if ([401, 403].includes(r.status)) fail(probe, 'P2', `admin ${r.status}`, `Admin is denied ${loc}`);
      else pass(probe);
    }
    report.matrix.push(row);
  }
  // IDOR: object ids discovered from User A's own listing, then read (and, locally, empty-write) as User B.
  for (const pattern of target.idor ?? []) {
    if (!t.userA || !t.userB) break;
    const list = await client.request('GET', pattern.list, {token: t.userA, identity: 'userA'});
    const items = Array.isArray(list.json) ? list.json : (list.json?.results ?? list.json?.data ?? []);
    const id = items?.[0]?.[pattern.idField ?? 'id'];
    const loc = `GET ${pattern.detail}`;
    if (id === undefined) {
      assertions.push({probe: {surface: 'api', location: loc, deviceProfile: 'userB', defectClass: 'idor-read'}, status: 'skipped', title: 'User A has no object to probe'});
      continue;
    }
    const detail = pattern.detail.replace(/\{[^}]+\}/, encodeURIComponent(String(id)));
    const own = await client.request('GET', detail, {token: t.userA, identity: 'userA'});
    const other = await client.request('GET', detail, {token: t.userB, identity: 'userB'});
    const probe = {surface: 'api' as const, location: loc, deviceProfile: 'userB', defectClass: 'idor-read'};
    if (own.status < 300 && other.status < 300) fail(probe, 'P1', 'other user 2xx', `User B can read User A's object via ${loc}`);
    else pass(probe);
    if (pattern.writeMethod && client.mutatingAllowed && env.kind !== 'production') {
      const w = await client.request(pattern.writeMethod, detail, {token: t.userB, identity: 'userB', body: {}});
      const wp = {surface: 'api' as const, location: `${pattern.writeMethod} ${pattern.detail}`, deviceProfile: 'userB', defectClass: 'idor-write-suspect'};
      // Authorization should reject before validation: 2xx/400 for another user's object suggests a missing ownership check.
      if (w.status < 300 || w.status === 400) fail(wp, 'P1', `other user ${w.status}`, `User B's write to User A's object is not rejected (${w.status})`);
      else pass(wp);
    }
  }
  const blocked = Object.keys(t).length === 0 ? `No test accounts available (${missing.join(', ')}); only anonymous checks ran` : undefined;
  return finish(dir, 'authz-report.json', report, client, assertions, 'AuthN/AuthZ matrix', {target: target.id, roles: Object.keys(t), missingAccounts: missing}, blocked && !assertions.length ? blocked : undefined);
}

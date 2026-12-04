/**
 * Request guard for the API oracles (W11, D-36). Every request of an oracle run passes `guardRequest` before it leaves.
 * It is deliberately blunt: a refused call is only a lost probe, a wrong call on the shared staging server is real damage.
 *
 *  1. Deny-list (any method): delete-all, purge, wipe, truncate, flush, reset, clear.
 *  2. Bulk guard (any method): never call an endpoint whose view deletes or bulk-modifies objects that may not belong to a
 *     test account (bulk / batch / mass / "all" / multiple / cleanup / prune / expire / empty ...).
 *  3. Single-object guard: PUT, PATCH and DELETE must address one object by id (a numeric or uuid segment, or one of the
 *     oracle's own sentinel placeholders), never a collection.
 *  4. Admin guard: a mutating call under an admin prefix is sent only with a sentinel placeholder id that matches no row,
 *     so an admin view that is reached by mistake can act on nothing real.
 */
export type GuardVerdict = {ok: true} | {ok: false; code: 'deny-list' | 'bulk-endpoint' | 'collection-modify' | 'admin-without-sentinel'; reason: string};

export const DENY_LIST = /(delete[_-]?all|purge|wipe|truncate|flush|reset|clear)/i;
export const BULK_ENDPOINT = /(bulk|batch|mass[-_/]|multi(ple)?[-_/]|\ball\b|[-_/]all(?=[-_/]|$)|\ball[-_]|everyone|cleanup|clean[-_]up|prune|expire|empty|sweep|revoke[-_]all|mark[-_]all|delete[-_]many|update[-_]many)/i;
const SENTINELS = ['999999999', '00000000-0000-0000-0000-000000000000', 'ta-w11-none'];
const ID_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|ta-w11-none)$/i;
const ADMIN_PREFIX = /^\/(api\/v1\/)?(administrator|admin)(\/|$)/;
const READ = new Set(['GET', 'HEAD', 'OPTIONS']);

export function guardRequest(method: string, rawPath: string): GuardVerdict {
  const path = rawPath.replace(/^https?:\/\/[^/]+/, '').split(/[?#]/)[0];
  const m = method.toUpperCase();
  let decoded = path;
  try { decoded = decodeURIComponent(path); } catch { /* keep raw */ }
  if (DENY_LIST.test(decoded)) return {ok: false, code: 'deny-list', reason: `${m} ${path} matches the destructive deny-list`};
  if (BULK_ENDPOINT.test(decoded)) return {ok: false, code: 'bulk-endpoint', reason: `${m} ${path} may delete or bulk-modify objects that no test account owns`};
  if (READ.has(m)) return {ok: true};
  const segments = decoded.split('/').filter(Boolean);
  if (['PUT', 'PATCH', 'DELETE'].includes(m) && !segments.some(s => ID_SEGMENT.test(s)))
    return {ok: false, code: 'collection-modify', reason: `${m} ${path} addresses a collection, not one object`};
  if (ADMIN_PREFIX.test(decoded) && !segments.some(s => SENTINELS.includes(s)))
    return {ok: false, code: 'admin-without-sentinel', reason: `${m} ${path} is an admin mutation without a sentinel id`};
  return {ok: true};
}

export const isGuarded = (method: string, path: string) => !guardRequest(method, path).ok;

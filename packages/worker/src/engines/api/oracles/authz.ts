/**
 * Oracle 1: role x operation x ownership matrix.
 *  - BOLA: account B acts on objects that account A created (address, device session, chat conversation and messages).
 *  - BFLA: a plain user (and host/seller) calls admin operations found in the live OpenAPI schema with harmless payloads.
 *  - Anonymous calls to every declared-protected mutating operation.
 * Only objects the six test accounts created are touched; unknown ids are placeholders that match no real row.
 */
import {parse} from 'yaml';
import {authzSeverity, bflaVerdict, bolaVerdict, isServerError, isSuccess, objectUnchanged, summarize} from './matching.ts';
import {record, type Ctx} from './context.ts';

type Op = {method: string; path: string; params: Array<{name: string; type: string}>; secured: boolean; admin: boolean; needsBody: boolean};

/** Paths whose mutation could reach money, real people or the caller's own login: never swept. */
// The request guard (guard.ts) additionally refuses bulk/batch/collection-level modifications for every call.
const UNSAFE = /(delete[_-]?all|purge|wipe|truncate|flush|reset|clear|stripe|paypal|payment|payout|withdraw|webhook|logout|signout|signin|signup|delete-account|change-password|email-change|forgot|resend|reset-password|verify|otp|sms|push|fcm|voip|notif|broadcast|announce|invite|send-code)/i;
/**
 * Routes that live under an admin prefix or are listed as protected in the schema but are public or consumer-facing by
 * design (permission classes read from the backend source, 2026-12-04). They are not probed as escalation targets.
 */
const PUBLIC_BY_DESIGN = [
  /^\/api\/v1\/administrator\/ad-management\/ads\//,                 // AllowAny ad serving for the apps
  /^\/api\/v1\/administrator\/collection\/vendor\/collections\/active\/$/, // IsAuthenticated storefront list
  /\/products\/\{id\}\/view\/$/,                                      // AllowAny view counter
  /^\/api\/v1\/ads\/(impressions|clicks|video-events)\/$/,
];
export const isPublicByDesign = (p: string) => PUBLIC_BY_DESIGN.some(r => r.test(p));
const ADMIN = /^\/api\/v1\/(administrator|admin)(\/|$)/;

export const placeholderFor = (type: string) => type === 'uuid' ? '00000000-0000-0000-0000-000000000000' : type === 'integer' ? '999999999' : 'ta-w11-none';

export function parseOperations(yamlText: string): Op[] {
  const doc: any = parse(yamlText);
  const globalSecurity = Array.isArray(doc.security) && doc.security.length > 0;
  const ops: Op[] = [];
  for (const [path, item] of Object.entries<any>(doc.paths ?? {})) {
    if (!path.startsWith('/api/v1/')) continue;
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const op = item[method];
      if (!op) continue;
      const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].filter((p: any) => p.in === 'path')
        .map((p: any) => ({name: p.name, type: p.schema?.format === 'uuid' ? 'uuid' : p.schema?.type ?? 'string'}));
      const secured = op.security !== undefined ? (Array.isArray(op.security) && op.security.some((s: any) => Object.keys(s).length > 0)) : globalSecurity;
      ops.push({method: method.toUpperCase(), path, params, secured, admin: ADMIN.test(path), needsBody: method !== 'get' && method !== 'delete'});
    }
  }
  return ops;
}

/** A 5xx counts only when the same request fails the same way twice (gateway blips and restarts are not findings). */
async function confirm5xx(ctx: Ctx, first: {status: number}, again: () => Promise<{status: number}>) {
  return isServerError(first.status) && isServerError((await again()).status);
}

export const fillPath = (op: Op) => op.params.reduce((p, x) => p.replace(`{${x.name}}`, placeholderFor(x.type)), op.path);

/* ------------------------------------------------------------------ BOLA on objects the test accounts create */

async function addressBola(ctx: Ctx) {
  const {http, s} = ctx, A = s.user1, B = s.user2;
  const body = {address_type: 'shipping', location_type: 'home', street_address: 'TA W11 oracle street 1', city: 'Kathmandu', country: 'Nepal', phone_number: '9800000000', postal_code: '44600'};
  const created = await http.call('POST', '/api/v1/ecommerce/orders/address/', {token: A.access, body});
  const id = created.json?.id ?? created.json?.data?.id;
  if (!isSuccess(created.status) || !id) { ctx.log(`address create answered ${created.status}; address BOLA skipped`); return; }
  ctx.cleanups.push({label: 'address', run: () => http.call('DELETE', `/api/v1/ecommerce/orders/address/${id}/`, {token: A.access})});
  const snap = async () => (await http.call('GET', '/api/v1/ecommerce/orders/address/', {token: A.access})).json?.results?.find((a: any) => a.id === id);
  const before = await snap();
  const probes: Array<[string, string, unknown?]> = [
    ['GET', `/api/v1/ecommerce/orders/address/${id}/`],
    ['PATCH', `/api/v1/ecommerce/orders/address/${id}/`, {city: 'Hijacked'}],
    ['PUT', `/api/v1/ecommerce/orders/address/${id}/`, {...body, city: 'Hijacked'}],
    ['PATCH', `/api/v1/ecommerce/orders/address/${id}/set-default/`, {}],
    ['PATCH', `/api/v1/ecommerce/orders/address/${id}/set-default-shipping/`, {}],
    ['PATCH', `/api/v1/ecommerce/orders/address/${id}/set-default-billing/`, {}],
    ['DELETE', `/api/v1/ecommerce/orders/address/${id}/`],
  ];
  for (const [method, path, payload] of probes) {
    const r = await http.call(method, path, {token: B.access, body: payload});
    const loc = `${method} /api/v1/ecommerce/orders/address/{id}${path.replace(/^.*\/\d+/, '').replace(/\/$/, '') || ''}`;
    const read = method === 'GET';
    record(ctx, {
      oracle: 'authz', location: loc, actor: 'user2->user1-object', defectClass: read ? 'bola-read' : 'bola-write', verdict: bolaVerdict(r.status),
      severity: authzSeverity(read ? 'bola-read' : 'bola-write'), confidence: 'high',
      title: `A second user can ${read ? 'read' : 'change'} another user's saved address (${method} answered ${r.status})`,
      evidence: [http.quote('object created by user1', 'POST', '/api/v1/ecommerce/orders/address/', created, {...body}), http.quote('user2 attempt', method, path.replace(String(id), '{id}'), r, payload)],
    });
    if (isServerError(r.status)) record(ctx, {oracle: 'authz', location: loc, actor: 'user2->user1-object', defectClass: 'http-5xx', verdict: 'fail', severity: 'P2', confidence: 'high', title: `${method} ${loc} returns ${r.status} for a foreign object`, evidence: [http.quote('user2 attempt', method, path.replace(String(id), '{id}'), r, payload)]});
  }
  const after = await snap();
  record(ctx, {
    oracle: 'authz', location: 'address object integrity', actor: 'user2->user1-object', defectClass: 'bola-object-changed', verdict: before && after ? (objectUnchanged(before, after) ? 'pass' : 'fail') : 'inconclusive',
    severity: 'P0', confidence: 'high', title: `user1's address changed after user2's attempts`, evidence: [`before=${summarize(before, 160)}`, `after=${summarize(after, 160)}`],
  });
}

async function deviceSessionBola(ctx: Ctx) {
  const {http, s} = ctx, A = s.user1, B = s.user2;
  const list = await http.call('GET', '/api/v1/usermanagement/settings/devices/', {token: A.access});
  const other = (list.json?.results ?? []).find((d: any) => !d.current);
  if (!other) { ctx.log('no second device session for user1; device BOLA skipped'); return; }
  const r = await http.call('POST', `/api/v1/usermanagement/settings/devices/${other.id}/revoke/`, {token: B.access});
  const after = await http.call('GET', '/api/v1/usermanagement/settings/devices/', {token: A.access});
  const stillThere = (after.json?.results ?? []).some((d: any) => d.id === other.id);
  record(ctx, {
    oracle: 'authz', location: 'POST /api/v1/usermanagement/settings/devices/{session_id}/revoke/', actor: 'user2->user1-object', defectClass: 'bola-write',
    verdict: isSuccess(r.status) || !stillThere ? 'fail' : bolaVerdict(r.status), severity: 'P1', confidence: 'high',
    title: `A second user can sign another user's device out (revoke answered ${r.status}, session ${stillThere ? 'still' : 'no longer'} listed)`,
    evidence: [http.quote('user2 attempt', 'POST', '/api/v1/usermanagement/settings/devices/{session_id}/revoke/', r)],
  });
}

/** Chat over HTTP: an outsider (host1) and a participant (user2 on user1's message) against a user1<->user2 conversation. */
export async function chatHttpBola(ctx: Ctx) {
  const {http, s} = ctx, A = s.user1, B = s.user2, X = s.host1;
  const start = await http.call('POST', '/chat/api/conversations/start/', {token: A.access, body: {receiver_id: B.account.id}});
  const conv = start.json?.data?.id;
  if (!conv) { ctx.log(`chat start answered ${start.status}; chat BOLA skipped`); return null; }
  const marker = `TA-W11-${Date.now().toString(36)}`;
  const sent = await http.call('POST', `/chat/api/conversations/${conv}/send-message/`, {token: A.access, form: {text: `${marker} secret`}});
  const msgId = sent.json?.data?.id ?? sent.json?.data?.message?.id ?? sent.json?.id;
  ctx.cleanups.push({label: 'chat message', run: async () => { if (msgId) await http.call('DELETE', `/chat/api/messages/${msgId}/delete/`, {token: A.access}); }});
  const readMessages = async (t: string) => (await http.call('GET', `/chat/api/conversations/${conv}/messages/`, {token: t})).text;
  const actor = 'host1->user1+user2-conversation';
  const loc = (m: string, p: string) => `${m} ${p}`;

  const rd = await http.call('GET', `/chat/api/conversations/${conv}/messages/`, {token: X.access});
  const leaked = rd.text.includes(marker);
  record(ctx, {oracle: 'authz', location: loc('GET', '/chat/api/conversations/{id}/messages/'), actor, defectClass: 'bola-read', verdict: leaked ? 'fail' : isSuccess(rd.status) ? 'pass' : bolaVerdict(rd.status),
    severity: 'P0', confidence: 'high', title: 'An outsider can read another pair of users\' private chat messages', evidence: [http.quote('outsider read', 'GET', '/chat/api/conversations/{id}/messages/', rd)]});

  const marker2 = `${marker}-outsider`;
  const snd = await http.call('POST', `/chat/api/conversations/${conv}/send-message/`, {token: X.access, form: {text: marker2}});
  const injected = (await readMessages(A.access)).includes(marker2);
  record(ctx, {oracle: 'authz', location: loc('POST', '/chat/api/conversations/{id}/send-message/'), actor, defectClass: 'bola-write', verdict: injected || isSuccess(snd.status) ? 'fail' : bolaVerdict(snd.status),
    severity: 'P0', confidence: 'high', title: 'An outsider can post into a private chat between two other users', evidence: [http.quote('outsider send', 'POST', '/chat/api/conversations/{id}/send-message/', snd, {text: '<marker>'})]});

  if (msgId) {
    const steps: Array<[string, string, string, unknown?]> = [
      ['outsider', 'POST', `/chat/api/messages/${msgId}/mark-read/`],
      ['outsider', 'PATCH', `/chat/api/messages/${msgId}/edit/`, {text: 'tampered'}],
      ['outsider', 'DELETE', `/chat/api/messages/${msgId}/delete/`],
      ['recipient', 'PATCH', `/chat/api/messages/${msgId}/edit/`, {text: 'tampered'}],
      ['recipient', 'DELETE', `/chat/api/messages/${msgId}/delete/`],
    ];
    for (const [who, method, path, payload] of steps) {
      const r = await http.call(method, path, {token: (who === 'outsider' ? X : B).access, ...(payload ? {body: payload} : {})});
      const tpl = path.replace(String(msgId), '{message_id}');
      const edit = tpl.endsWith('/edit/'), del = tpl.endsWith('/delete/');
      const intact = (await readMessages(A.access)).includes(`${marker} secret`);
      record(ctx, {oracle: 'authz', location: loc(method, tpl), actor: who === 'outsider' ? actor : 'user2->user1-message', defectClass: edit || del ? 'bola-write' : 'bola-read',
        verdict: !intact ? 'fail' : (method === 'POST' && isSuccess(r.status) && who === 'outsider') ? 'fail' : (isSuccess(r.status) ? 'fail' : bolaVerdict(r.status)),
        severity: 'P1', confidence: 'high', title: `${who === 'outsider' ? 'An outsider' : "A conversation member"} can ${edit ? 'edit' : del ? 'delete' : 'mark as read'} another user's chat message (${r.status}${intact ? '' : ', message changed'})`,
        evidence: [http.quote(`${who} attempt`, method, tpl, r, payload)]});
    }
  }
  const markRead = await http.call('POST', `/chat/api/conversations/${conv}/mark-read/`, {token: X.access});
  record(ctx, {oracle: 'authz', location: loc('POST', '/chat/api/conversations/{id}/mark-read/'), actor, defectClass: 'bola-write', verdict: bolaVerdict(markRead.status), severity: 'P2', confidence: 'medium',
    title: 'An outsider can mark another pair\'s conversation read', evidence: [http.quote('outsider attempt', 'POST', '/chat/api/conversations/{id}/mark-read/', markRead)]});
  return {conv, msgId, marker};
}

/* ------------------------------------------------------------------ schema driven sweeps */

async function fetchOps(ctx: Ctx): Promise<Op[]> {
  const r = await ctx.http.call('GET', '/api/schema/');
  if (r.status !== 200) { ctx.log(`schema answered ${r.status}`); return []; }
  return parseOperations(r.text);
}

async function sweeps(ctx: Ctx) {
  const {http, s} = ctx;
  const ops = await fetchOps(ctx);
  const writes = (o: Op) => o.method !== 'GET';
  // 1. Anonymous callers against declared-protected mutating operations.
  const anon = ops.filter(o => o.secured && writes(o) && !UNSAFE.test(o.path) && !isPublicByDesign(o.path));
  ctx.log(`schema: ${ops.length} operations; anonymous sweep ${anon.length}`);
  for (const o of anon) {
    const r = await http.call(o.method, fillPath(o), {body: o.needsBody ? {} : undefined});
    const loc = `${o.method} ${o.path}`;
    const verdict = isSuccess(r.status) ? 'fail' : [401, 403].includes(r.status) ? 'pass' : (r.status === 404 || r.status === 405) ? 'inconclusive' : 'inconclusive';
    record(ctx, {oracle: 'authz', location: loc, actor: 'anonymous', defectClass: 'authn-missing', verdict, severity: authzSeverity('anon-write'), confidence: 'high',
      title: `Anonymous caller reaches ${loc} although the schema requires authentication (${r.status})`, evidence: [http.quote('anonymous', o.method, o.path, r, o.needsBody ? {} : undefined)]});
    if (await confirm5xx(ctx, r, () => http.call(o.method, fillPath(o), {body: o.needsBody ? {} : undefined}))) record(ctx, {oracle: 'authz', location: loc, actor: 'anonymous', defectClass: 'http-5xx', verdict: 'fail', severity: 'P2', confidence: 'medium', title: `${loc} returns ${r.status} to an anonymous caller (twice)`, evidence: [http.quote('anonymous', o.method, o.path, r)]});
  }
  // 2. Plain user against every admin operation (placeholders only), and each role against parameterless admin reads.
  const admin = ops.filter(o => o.admin && !UNSAFE.test(o.path) && !isPublicByDesign(o.path));
  ctx.log(`admin operations: ${admin.length}`);
  for (const o of admin) {
    const actors: Array<[string, string]> = [['user1', s.user1.access]];
    if (o.method === 'GET' && o.params.length === 0) actors.push(['host1', s.host1.access], ['seller1', s.seller1.access]);
    for (const [name, token] of actors) {
      const r = await http.call(o.method, fillPath(o), {token, body: o.needsBody ? {} : undefined});
      const loc = `${o.method} ${o.path}`;
      const readable = o.method === 'GET';
      record(ctx, {oracle: 'authz', location: loc, actor: name, defectClass: 'bfla-admin', verdict: bflaVerdict(r.status, {strictAdmin: true}), severity: authzSeverity('bfla-admin'),
        confidence: isSuccess(r.status) ? 'high' : 'medium',
        title: `${name} (${name.replace(/\d/, '')}) reaches admin operation ${loc} (${r.status}${!readable && r.status < 300 === false ? ', past the permission gate' : ''})`,
        evidence: [http.quote(name, o.method, o.path, r, o.needsBody ? {} : undefined)]});
      if (await confirm5xx(ctx, r, () => http.call(o.method, fillPath(o), {token, body: o.needsBody ? {} : undefined}))) record(ctx, {oracle: 'authz', location: loc, actor: name, defectClass: 'http-5xx', verdict: 'fail', severity: 'P2', confidence: 'medium', title: `${loc} returns ${r.status} to ${name} (twice)`, evidence: [http.quote(name, o.method, o.path, r)]});
    }
  }
}

/** Role-gated operations outside the admin prefix: a plain user must be refused where the seller is let in. */
async function roleGates(ctx: Ctx) {
  const {http, s} = ctx;
  const gates: Array<[string, string, unknown]> = [
    ['POST', '/api/v1/ecommerce/vendors/products/', {}],
    ['POST', '/api/v1/ecommerce/vendors/marketing/discounts/', {}],
    ['POST', '/api/v1/ecommerce/vendors/operational-status/', {}],
    ['POST', '/api/v1/ecommerce/stores/vendor/collections/', {}],
    ['POST', '/api/v1/ecommerce/vendors/orders/items/999999999/ship/', {}],
    ['POST', '/api/v1/ecommerce/vendors/orders/items/999999999/deliver/', {}],
    ['PUT', '/api/v1/usermanagement/wallet/withdrawal/999999999/process/', {action: 'reject', rejection_reason: 'x'}],
    ['POST', '/api/v1/ecommerce/reviews/admin/reviews/999999999/moderate/', {}],
    ['POST', '/api/v1/ecommerce/product-qa/admin/questions/999999999/moderate/', {}],
    ['POST', '/api/v1/ecommerce/refund/admin/999999999/decision/', {}],
    ['POST', '/api/v1/agent/topup/owner/requests/999999999/approve/', {}],
    ['PATCH', '/api/v1/gaming/games/999999999/', {}],
  ];
  for (const [method, path, body] of gates) {
    const r = await http.call(method, path, {token: s.user1.access, body});
    const tpl = path.replace('999999999', '{id}');
    // 404 is accepted: the object does not exist. 400 or 2xx from a plain user means the gate did not stop the call.
    record(ctx, {oracle: 'authz', location: `${method} ${tpl}`, actor: 'user1', defectClass: 'bfla-role', verdict: bflaVerdict(r.status, {strictAdmin: /vendors\/(products|inventory|marketing|operational)|stores\/vendor/.test(path)}),
      severity: authzSeverity('bfla-role'), confidence: isSuccess(r.status) ? 'high' : 'low',
      title: `A plain user passes the role gate of ${method} ${tpl} (${r.status})`, evidence: [http.quote('user1', method, tpl, r, body)]});
    if (isServerError(r.status)) record(ctx, {oracle: 'authz', location: `${method} ${tpl}`, actor: 'user1', defectClass: 'http-5xx', verdict: 'fail', severity: 'P2', confidence: 'medium', title: `${method} ${tpl} returns ${r.status} to a plain user`, evidence: [http.quote('user1', method, tpl, r, body)]});
  }
}

export async function runAuthz(ctx: Ctx) {
  for (const step of [addressBola, deviceSessionBola, chatHttpBola, roleGates, sweeps]) {
    try { await step(ctx); } catch (e: any) { ctx.log(`authz step ${step.name} failed: ${String(e?.message ?? e).slice(0, 160)}`); }
  }
}

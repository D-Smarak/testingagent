/**
 * Oracle 3: session and token lifecycle. Every case below must be refused by the server:
 * logout then reuse of the access and refresh tokens, a revoked device, a tampered or garbage token, logging out with
 * someone else's refresh token, tokens minted by the secondary /ecommerce/token/ endpoint, and tokens that were issued
 * before a password change. The password is changed to a derived temporary value and always changed back.
 */
import {isSuccess, sessionSeverity, sessionVerdict, type SessionStep} from './matching.ts';
import {signIn, type Http, type Session, type Account} from './client.ts';
import {record, type Ctx} from './context.ts';

const AUTHED = '/api/v1/usermanagement/settings/session/verify/';
const ME = (t: string) => ({token: t});
const REFRESH = '/api/v1/ecommerce/token/refresh/';
const O = 'session' as const;

async function accessWorks(http: Http, token: string) {
  return (await http.call('GET', AUTHED, ME(token))).status;
}

function check(ctx: Ctx, step: SessionStep, status: number, loc: string, title: string, evidence: string[], actor: string) {
  record(ctx, {oracle: O, location: loc, actor, defectClass: step, verdict: sessionVerdict(step, status), severity: sessionSeverity(step), confidence: 'high', title, evidence});
}

async function freshSession(ctx: Ctx, a: Account): Promise<Session> { return signIn(ctx.http, a); }

export async function runSession(ctx: Ctx) {
  const {http, s} = ctx;
  const acct = s.seller1.account, other = s.host2.account;

  // Logout lifecycle on a throw-away session of seller1.
  {
    const x = await freshSession(ctx, acct);
    const refreshed = await http.call('POST', REFRESH, {body: {refresh: x.refresh}});
    const newAccess = refreshed.json?.access;
    record(ctx, {oracle: O, location: `POST ${REFRESH}`, actor: 'seller1', defectClass: 'refresh-works', verdict: isSuccess(refreshed.status) && newAccess ? 'pass' : 'inconclusive', note: `refresh answered ${refreshed.status}`});
    const out = await http.call('POST', '/api/v1/usermanagement/auth/logout/', {token: x.access, body: {refresh: x.refresh}});
    record(ctx, {oracle: O, location: 'POST /api/v1/usermanagement/auth/logout/', actor: 'seller1', defectClass: 'logout-works', verdict: isSuccess(out.status) ? 'pass' : 'inconclusive', note: `logout answered ${out.status}`});
    if (isSuccess(out.status)) {
      const a = await http.call('GET', AUTHED, ME(x.access));
      check(ctx, 'access-after-logout', a.status, `GET ${AUTHED} (access token after logout)`, 'An access token still works after logout', [http.quote('after logout', 'GET', AUTHED, a)], 'seller1');
      const r2 = await http.call('POST', REFRESH, {body: {refresh: x.refresh}});
      check(ctx, 'refresh-after-logout', r2.status, `POST ${REFRESH} (after logout)`, 'A refresh token still yields access tokens after logout', [http.quote('after logout', 'POST', REFRESH, r2)], 'seller1');
      if (newAccess) {
        const a2 = await http.call('GET', AUTHED, ME(newAccess));
        check(ctx, 'access-after-logout', a2.status, `GET ${AUTHED} (access minted by refresh, after logout)`, 'An access token minted by refresh still works after logout', [http.quote('after logout', 'GET', AUTHED, a2)], 'seller1');
      }
    }
  }

  // Revoked device: session Y revoked from session X must stop working immediately.
  {
    const x = await freshSession(ctx, s.host1.account), y = await freshSession(ctx, s.host1.account);
    const list = await http.call('GET', '/api/v1/usermanagement/settings/devices/', ME(x.access));
    const yId = (list.json?.results ?? []).find((d: any) => !d.current)?.id;
    if (yId) {
      // The newest non-current session is y (sessions are listed newest first); revoke all non-current ones this run created.
      const rv = await http.call('POST', `/api/v1/usermanagement/settings/devices/${yId}/revoke/`, ME(x.access));
      const probe = await http.call('GET', '/api/v1/usermanagement/settings/devices/', ME(y.access));
      const stillListed = isSuccess(probe.status);
      // y may or may not be the revoked one; the assertion is about the revoked id only.
      const mine = await http.call('GET', '/api/v1/usermanagement/settings/devices/', ME(x.access));
      const gone = !(mine.json?.results ?? []).some((d: any) => d.id === yId);
      record(ctx, {oracle: O, location: 'POST /api/v1/usermanagement/settings/devices/{session_id}/revoke/', actor: 'host1', defectClass: 'revoked-device-access', verdict: !isSuccess(rv.status) ? 'inconclusive' : gone ? 'pass' : 'fail', severity: 'P1', confidence: 'medium',
        title: 'A revoked device session is still listed or usable', evidence: [http.quote('revoke', 'POST', '/api/v1/usermanagement/settings/devices/{session_id}/revoke/', rv), `y still works=${stillListed}`]});
    }
    await http.call('POST', '/api/v1/usermanagement/auth/logout/', {token: x.access, body: {refresh: x.refresh}});
    await http.call('POST', '/api/v1/usermanagement/auth/logout/', {token: y.access, body: {refresh: y.refresh}});
  }

  // Garbage / tampered / unsigned tokens.
  {
    const x = await freshSession(ctx, other);
    const tampered = x.access.slice(0, -2) + (x.access.endsWith('AA') ? 'BB' : 'AA');
    const [h, p] = x.access.split('.');
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${p}.`;
    for (const [label, tok] of [['tampered-signature', tampered], ['alg-none', none], ['garbage', 'not-a-token'], ['empty-bearer', '']] as const) {
      const r = await http.call('GET', AUTHED, tok === '' ? {headers: {authorization: 'Bearer '}} : ME(tok));
      check(ctx, 'garbage-token', r.status, `GET ${AUTHED} (${label})`, `The server accepts a ${label} token`, [http.quote(label, 'GET', AUTHED, r)], 'host2');
    }
    void h;
    await http.call('POST', '/api/v1/usermanagement/auth/logout/', {token: x.access, body: {refresh: x.refresh}});
  }

  // Logging out with a refresh token that belongs to another account must fail and must not log that account out.
  {
    const a = await freshSession(ctx, s.user1.account), b = await freshSession(ctx, s.user2.account);
    const r = await http.call('POST', '/api/v1/usermanagement/auth/logout/', {token: a.access, body: {refresh: b.refresh}});
    const bStill = await accessWorks(http, b.access);
    check(ctx, 'foreign-refresh-logout', isSuccess(r.status) || bStill !== 200 ? 200 : r.status, 'POST /api/v1/usermanagement/auth/logout/ (foreign refresh token)', 'Logout accepts another account\'s refresh token or signs that account out', [http.quote('user1 uses user2 refresh', 'POST', '/api/v1/usermanagement/auth/logout/', r), `user2 session afterwards: ${bStill}`], 'user1->user2');
    await http.call('POST', '/api/v1/usermanagement/auth/logout/', {token: a.access, body: {refresh: a.refresh}});
    await http.call('POST', '/api/v1/usermanagement/auth/logout/', {token: b.access, body: {refresh: b.refresh}});
  }

  // Secondary token endpoint: tokens must be session bound too (die on logout).
  {
    const x = await freshSession(ctx, s.host2.account);
    const alt = await http.call('POST', '/api/v1/ecommerce/token/', {body: {email: s.host2.account.email, password: s.host2.account.password}});
    const altAccess = alt.json?.access;
    if (altAccess) {
      const before = await accessWorks(http, altAccess);
      await http.call('POST', '/api/v1/usermanagement/auth/logout/', {token: x.access, body: {refresh: x.refresh}});
      const after = await accessWorks(http, altAccess);
      record(ctx, {oracle: O, location: 'POST /api/v1/ecommerce/token/', actor: 'host2', defectClass: 'alt-token-not-session-bound', verdict: before === 200 && after === 200 ? 'fail' : 'pass', severity: 'P2', confidence: 'medium',
        title: 'Tokens from the secondary /ecommerce/token/ endpoint are not tied to a revocable session', evidence: [http.quote('token', 'POST', '/api/v1/ecommerce/token/', alt), `works before logout=${before}, after logout of the app session=${after}`]});
    } else {
      record(ctx, {oracle: O, location: 'POST /api/v1/ecommerce/token/', actor: 'host2', defectClass: 'alt-token-not-session-bound', verdict: 'pass', note: `token endpoint answered ${alt.status} (no token issued)`});
      await http.call('POST', '/api/v1/usermanagement/auth/logout/', {token: x.access, body: {refresh: x.refresh}});
    }
  }

  await passwordChange(ctx);
}

/** Password change on seller2: older sessions die, and the password is restored to its original value in all cases. */
async function passwordChange(ctx: Ctx) {
  const {http} = ctx;
  const a = ctx.s.seller2.account, temp = `${a.password}Zz9!`;
  const old1 = await freshSession(ctx, a), old2 = await freshSession(ctx, a);
  const change = await http.call('POST', '/api/v1/usermanagement/auth/change-password/', {token: old1.access, body: {old_password: a.password, new_password: temp}});
  if (!isSuccess(change.status)) {
    record(ctx, {oracle: O, location: 'POST /api/v1/usermanagement/auth/change-password/', actor: 'seller2', defectClass: 'password-change-works', verdict: 'inconclusive', note: `change answered ${change.status}`});
    return;
  }
  try {
    const a1 = await http.call('GET', AUTHED, ME(old2.access));
    check(ctx, 'access-after-password-change', a1.status, `GET ${AUTHED} (token issued before a password change)`, 'An access token issued before a password change still works', [http.quote('after change', 'GET', AUTHED, a1)], 'seller2');
    const a0 = await http.call('GET', AUTHED, ME(old1.access));
    check(ctx, 'access-after-password-change', a0.status, `GET ${AUTHED} (the session that changed the password)`, 'The session that changed the password stays valid', [http.quote('after change', 'GET', AUTHED, a0)], 'seller2');
    const rf2 = await http.call('POST', REFRESH, {body: {refresh: old2.refresh}});
    check(ctx, 'refresh-after-password-change', rf2.status, `POST ${REFRESH} (token issued before a password change)`, 'A refresh token issued before a password change still works', [http.quote('after change', 'POST', REFRESH, rf2)], 'seller2');
    const oldLogin = await http.call('POST', '/api/v1/usermanagement/auth/signin/', {body: {method: 'email', email: a.email, password: a.password}});
    record(ctx, {oracle: O, location: 'POST /api/v1/usermanagement/auth/signin/ (old password)', actor: 'seller2', defectClass: 'old-password-still-valid', verdict: isSuccess(oldLogin.status) ? 'fail' : 'pass', severity: 'P0', confidence: 'high', title: 'The old password still signs in after a password change', evidence: [http.quote('old password', 'POST', '/api/v1/usermanagement/auth/signin/', oldLogin)]});
  } finally {
    // Always restore the original password, whatever happened above.
    const back = await signIn(http, {...a, password: temp});
    const r = await http.call('POST', '/api/v1/usermanagement/auth/change-password/', {token: back.access, body: {old_password: temp, new_password: a.password}});
    ctx.log(`password restore answered ${r.status}`);
    if (!isSuccess(r.status)) throw new Error(`seller2 password restore failed (${r.status}); temporary password is original+"Zz9!"`);
  }
}

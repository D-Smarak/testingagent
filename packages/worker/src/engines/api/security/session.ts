import {pick} from '../auth.ts';
import {tryRequest} from '../common.ts';
import {carrying, fill, openSession, probeAt, refused, succeeded, type Session, type Setup, type SuiteResult} from './context.ts';

const base64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const decode = (part: string | undefined) => { try { return JSON.parse(Buffer.from(part ?? '', 'base64url').toString()); } catch { return undefined; } };
/** Another first letter: the last one of a signature can carry unused bits, so changing it may change nothing. */
const swapped = (text: string) => (text[0] === 'A' ? 'B' : 'A') + text.slice(1);

/** Tokens nobody may accept, made from a real one. */
export function forgedTokens(token: string): {name: string; token: string}[] {
  const parts = token.split('.'), head = decode(parts[0]), claims = decode(parts[1]);
  if (parts.length !== 3 || !head || !claims) return [{name: 'a changed token', token: swapped(token)}];
  const later = base64({...claims, exp: Math.floor(Date.now() / 1000) + 10 * 365 * 86400});
  return [
    {name: 'a wrong signature', token: [parts[0], parts[1], swapped(parts[2]!)].join('.')},
    {name: 'a changed content with the old signature', token: [parts[0], later, parts[2]].join('.')},
    {name: 'no signature (alg none)', token: [base64({...head, alg: 'none'}), parts[1], ''].join('.')},
  ];
}

/** Opens and ends sessions of one account, and tries tokens that must not work. */
export async function sessionSuite(s: Setup): Promise<SuiteResult> {
  const c = s.security.session;
  if (!c) return {report: {}, summary: '', blocked: 'The API target declares no `security.session`'};
  const report: Record<string, unknown>[] = [], read = 'GET ' + c.probe.split('?')[0];
  const look = (session: Pick<Session, 'token' | 'cookie'>, path = c.probe) => tryRequest(s.client, 'GET', path, {headers: carrying(session)});
  /** Judges a request that must be refused. No answer, a server error or a request limit says nothing. */
  const mustFail = (location: string, cls: string, severity: 'P1' | 'P2' | 'P3', signature: string, title: string, status: number) => {
    report.push({check: signature, location, status});
    if (succeeded(status)) s.fail(probeAt(location, cls), severity, signature, title);
    else if (refused(status)) s.pass(probeAt(location, cls));
    else s.block(probeAt(location, cls), `${title}: no answer that says it (HTTP ${status})`);
  };
  const send = (r: {method: string; path: string; body?: Record<string, unknown>}, session: Session) =>
    tryRequest(s.client, r.method, r.path, {headers: carrying(session), body: r.body && fill(r.body, {refresh: session.refresh ?? ''})});

  /** A web app answers a sign-out with a redirect to its front page. */
  const signedOut = (status: number) => succeeded(status) || (['session-csrf', 'form-cookie'].includes(s.target.auth?.kind ?? '') && [302, 303].includes(status));

  const first = await openSession(s, c.role);
  const works = (await look(first)).status;
  if (!succeeded(works)) return {report: {checks: report}, summary: '', blocked: `The declared read answers ${works} to a person who just signed in`};

  mustFail(read, 'session-not-required', 'P1', 'no sign-in', 'Private data without any sign-in', (await tryRequest(s.client, 'GET', c.probe)).status);
  const bearer = first.token;
  if (bearer) {
    for (const f of forgedTokens(bearer)) mustFail(read, 'forged-token-accepted', 'P1', f.name, `A token with ${f.name} is accepted`, (await look({token: f.token})).status);
    const joint = c.probe.includes('?') ? '&' : '?';
    mustFail(read, 'token-in-address-accepted', 'P3', 'token in the address', 'The token also works in the address, where logs and the history keep it',
      (await tryRequest(s.client, 'GET', c.probe + joint + new URLSearchParams({access_token: bearer, token: bearer}))).status);
  }
  const loginAt = `POST ${(s.target.auth as {loginPath?: string}).loginPath}`;
  const loose = first.cookies.filter(k => !/;\s*httponly/i.test(k) && [first.token, first.refresh, first.cookie?.split('=').slice(1).join('=')].some(v => v && k.includes(v)));
  report.push({check: 'cookies', set: first.cookies.length, readableByScripts: loose.length});
  if (loose.length) s.fail(probeAt(loginAt, 'session-cookie-readable'), 'P2', loose.map(k => k.split('=')[0]).join(', '), 'A script on the page can read the cookie that holds the session (no HttpOnly)');
  else s.pass(probeAt(loginAt, 'session-cookie-readable'));

  if (c.refresh) {
    const at = `${c.refresh.method} ${c.refresh.path}`, session = await openSession(s, c.role);
    if (!session.refresh) s.block(probeAt(at, 'refresh-token-reusable'), `The sign-in carries no refresh token at ${c.refresh.tokenField}`);
    else {
      mustFail(read, 'refresh-token-as-access', 'P2', 'refresh token', 'The long-lived refresh token opens private data directly', (await look({token: session.refresh})).status);
      const next = await send(c.refresh, session), fresh = {token: pick(next.json, c.refresh.accessField), refresh: pick(next.json, c.refresh.tokenField)};
      if (!succeeded(next.status) || typeof fresh.token !== 'string') s.block(probeAt(at, 'refresh-token-reusable'), `Swapping a refresh token answered ${next.status}`);
      else {
        mustFail(at, 'refresh-token-reusable', 'P2', 'used twice', 'A refresh token that was already swapped works again, so a stolen copy stays useful', (await send(c.refresh, session)).status);
        report.push({check: 'after a second use, the session that swapped it', status: (await look({token: fresh.token})).status});
      }
      const ended = await openSession(s, c.role), out = await send(c.signOut, ended);
      if (!signedOut(out.status)) s.block(probeAt(at, 'refresh-token-survives-sign-out'), `Signing out answered ${out.status}`);
      else mustFail(at, 'refresh-token-survives-sign-out', 'P1', 'after sign-out', 'After signing out, the refresh token still opens a new session', (await send(c.refresh, ended)).status);
    }
  }

  const leaving = await openSession(s, c.role), other = await openSession(s, c.role), outAt = `${c.signOut.method} ${c.signOut.path}`;
  const out = await send(c.signOut, leaving);
  if (!signedOut(out.status)) s.block(probeAt(outAt, 'session-survives-sign-out'), `Signing out answered ${out.status}`);
  else mustFail(outAt, 'session-survives-sign-out', 'P2', 'after sign-out', 'The session still works after signing out', (await look(leaving)).status);
  if (c.signOutEverywhere) {
    const at = `${c.signOutEverywhere.method} ${c.signOutEverywhere.path}`, here = await openSession(s, c.role);
    if (!succeeded((await look(other)).status)) s.block(probeAt(at, 'session-survives-sign-out-everywhere'), 'The other session had ended before');
    else {
      const all = await send(c.signOutEverywhere, here);
      if (!succeeded(all.status)) s.block(probeAt(at, 'session-survives-sign-out-everywhere'), `Signing out everywhere answered ${all.status}`);
      else mustFail(at, 'session-survives-sign-out-everywhere', 'P2', 'other device', 'Signing out everywhere leaves another device signed in', (await look(other)).status);
    }
  }
  const claims = bearer && bearer.split('.').length === 3 ? decode(bearer.split('.')[1]) : undefined;
  return {report: {checks: report, tokenLifeSeconds: claims?.exp && claims?.iat ? claims.exp - claims.iat : null}, summary: `Sessions: ${report.length} checks`};
}

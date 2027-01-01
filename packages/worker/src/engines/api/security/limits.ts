import crypto from 'node:crypto';
import {resolveAccounts} from '../../../shared/credentials.ts';
import {loginPath, loginRequest} from '../auth.ts';
import {conclusive, tokens, tryRequest, type ApiAssertion} from '../common.ts';
import type {TargetClient} from '../../../shared/http-client.ts';
import {fill, probeAt, type Answer, type Setup, type SuiteResult} from './context.ts';

type Checks = {client: TargetClient; target: any; job: any; assertions: ApiAssertion[]; pass: (p: ApiAssertion['probe']) => void; fail: (p: ApiAssertion['probe'], s: ApiAssertion['severity'], sig: string, title: string) => void};

/**
 * Sign-in abuse: an unknown account and a known one with a wrong password must look the same, and wrong passwords must
 * be stopped. The second part uses only the throwaway account `bruteforce`, and never runs in production.
 */
export async function loginAbuse({client, target, job, assertions, pass, fail}: Checks, kind: string, surface: 'infra' | 'security') {
  const login = loginPath(target.auth), report: Record<string, any> = {};
  if (!login) return {loginProbes: 'skipped: the api target declares no login recipe'};
  const probe = (defectClass: string) => ({surface, location: 'POST ' + login, deviceProfile: 'any', defectClass});
  const {found} = await resolveAccounts(job, ['userA', 'bruteforce']);
  const signin = (account: Record<string, unknown>, password: string) => loginRequest(client, target.auth, {...account, password});
  /**
   * A web form answers a wrong password with 422 or 400, like any other mistake in a form. For an account that exists the
   * name is well formed, so the refusal comes from the sign-in itself; 401, 403 and 429 always do.
   */
  const form = target.auth.kind === 'session-csrf' || target.auth.kind === 'form-cookie';
  const answered = (status: number) => [401, 403, 429].includes(status) || (form && [400, 422].includes(status));
  const said = (r: {text: string}, name: unknown) => r.text.replaceAll(String(name), '').trim();
  if (found.userA) {
    // A plausible domain: a reserved TLD like .invalid can fail e-mail validation (HTTP 422) and look like enumeration.
    const madeUp = `ta-unknown-${crypto.randomUUID().slice(0, 8)}` + (found.userA.username ? '' : '@example.com');
    const unknown = await signin({email: madeUp, username: madeUp}, 'wrong-' + crypto.randomUUID());
    const known = await signin(found.userA, 'wrong-' + crypto.randomUUID());
    // The same refusal word for word: whatever the app checked, nobody can tell the two apart.
    const alike = form && answered(unknown.status) && unknown.status === known.status && said(unknown, madeUp) === said(known, found.userA.username ?? found.userA.email);
    report.enumeration = {unknown: unknown.status, knownWrongPassword: known.status};
    // Enumeration needs the unknown attempt to have reached authentication; an input check (422/400) on the made-up
    // address is no answer about whether the account exists.
    if (alike) pass(probe('user-enumeration'));
    else if (!conclusive(unknown.status) || !conclusive(known.status) || [400, 422].includes(unknown.status) || [400, 422].includes(known.status))
      assertions.push({probe: probe('user-enumeration'), status: 'blocked', title: `Enumeration probe inconclusive: unknown ${unknown.status}, known wrong-password ${known.status}`});
    else if (unknown.status !== known.status) fail(probe('user-enumeration'), 'P3', `${unknown.status} vs ${known.status}`, `Sign-in reveals whether an account exists (${unknown.status} for unknown vs ${known.status} for a wrong password)`);
    else pass(probe('user-enumeration'));
  }
  if (found.bruteforce && kind !== 'production') {
    const statuses: number[] = [];
    // Long random wrong passwords, so every attempt reaches authentication instead of failing length validation.
    for (let i = 0; i < 12; i++) statuses.push((await signin(found.bruteforce, 'wrong-' + crypto.randomBytes(16).toString('hex'))).status);
    report.bruteforce = statuses;
    const authAttempts = statuses.filter(answered).length;
    report.bruteforceAuthAttempts = authAttempts;
    if (authAttempts < 10) assertions.push({probe: probe('no-login-rate-limit'), status: 'blocked', title: 'Throttling probe inconclusive: attempts did not reach authentication'});
    else if (!statuses.includes(429)) fail(probe('no-login-rate-limit'), 'P2', 'no throttling after 12 failures', 'Repeated failed logins are not throttled');
    else pass(probe('no-login-rate-limit'));
  }
  return report;
}

/** Headers in which a visitor can claim to be somebody else; a limit that believes them counts for nothing. */
const pretend = (n: number) => ({'x-forwarded-for': `198.51.100.${n}`, 'x-real-ip': `198.51.100.${n}`, 'client-ip': `198.51.100.${n}`, forwarded: `for=198.51.100.${n}`});

/** Sign-in abuse, then every declared request again and again until the app stops it. */
export async function limitSuite(s: Setup): Promise<SuiteResult> {
  const report: Record<string, unknown> = {signIn: await loginAbuse(s, s.env.kind, 'security')}, rows: Record<string, unknown>[] = [];
  const roles = [...new Set(s.security.limits.flatMap(l => l.role ?? []))];
  const {tokens: sessions} = await tokens(s.job, s.client, roles);
  for (const l of s.security.limits) {
    const at = `${l.method} ${l.path}`, none = probeAt(at, 'no-rate-limit');
    if (l.role && !sessions[l.role]) { s.block(none, `${l.name}: no session for ${l.role}`); continue; }
    const run = Math.floor(Math.random() * 9000) + 1000;
    const attempt = (n: number, headers = {}): Promise<Answer> => tryRequest(s.client, l.method, fill(l.path, {n: String(n), run: String(run)}),
      {body: l.body && fill(l.body, {n: String(n), run: String(run)}), token: l.role && sessions[l.role], identity: l.role, headers: {...l.headers, ...headers}});
    const named = (r: Answer, codes: string[]) => codes.some(code => code === String(r.status) || r.text.includes(code));
    const stopped = (r: Answer) => r.status === 429 || r.status >= 400 && named(r, l.stoppedBy);
    const statuses: number[] = [];
    let stoppedAt = 0, guessed = 0;
    for (let n = 1; n <= l.attempts && !stoppedAt; n++) {
      const r = await attempt(n);
      statuses.push(r.status);
      if (stopped(r)) stoppedAt = n;
      else if (l.reachedBy.length ? named(r, l.reachedBy) : ![400, 403, 404, 405, 415, 422].includes(r.status)) guessed++;
    }
    const row: Record<string, unknown> = {name: l.name, request: at, statuses, guessed, stoppedAt: stoppedAt || null};
    rows.push(row);
    // A try that breaks on its form, or whose sender is refused (403), never reached the code behind the limit.
    if (stoppedAt) s.pass(none);
    else if (!statuses.every(conclusive) || guessed < l.attempts) { s.block(none, `${l.name}: the attempts did not get far enough (${[...new Set(statuses)].join(', ')})`); continue; }
    else { s.fail(none, l.severity, l.name, `${l.name}: ${l.attempts} tries in a row and none was stopped`); continue; }
    if (l.senderTrusted) { row.pretending = `not tried: ${l.senderTrusted}`; continue; }
    const again = await attempt(l.attempts + 1), around = await attempt(l.attempts + 2, pretend(run % 250 + 1));
    row.pretending = {same: again.status, asSomebodyElse: around.status};
    const bypass = probeAt(at, 'rate-limit-bypass');
    if (!stopped(again)) s.block(bypass, `${l.name}: the limit had already ended`);
    else if (around.status === 0) s.block(bypass, `${l.name}: no answer`);
    else if (!stopped(around)) s.fail(bypass, 'P2', 'x-forwarded-for', `${l.name}: a made-up sender address in a header gets around the limit`);
    else s.pass(bypass);
  }
  return {report: {...report, limits: rows}, summary: `Request limits: sign-in and ${rows.length} declared request(s)`};
}

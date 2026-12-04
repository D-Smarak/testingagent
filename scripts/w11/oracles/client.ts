import fs from 'node:fs';
import {RateLimiter, redact, summarize} from './matching.ts';

export type Account = {role: 'user' | 'host' | 'seller'; username: string; email: string; password: string; id: number; diamonds?: number; rupins?: number};
export type Session = {account: Account; access: string; refresh: string};
export type Res = {status: number; json: any; text: string; ms: number};

/** Test accounts are read at runtime only and never copied anywhere. */
export function loadAccounts(file: string): Account[] {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(raw) || raw.length < 6) throw new Error('expected the 6 W11 test accounts');
  return raw as Account[];
}

/** Keep every credential that was ever loaded out of reports. */
export const secretsOf = (accounts: Account[], extra: string[] = []) => [...accounts.flatMap(a => [a.password, a.email]), ...extra];

/**
 * One shared HTTP client: every call goes through a ≤ `perMinute` limiter (W11 rule: 120/min per device) and is recorded as a
 * redacted trace line, so a finding can quote the exact request it came from.
 */
export class Http {
  readonly trace: string[] = [];
  private readonly limiter: RateLimiter;
  requests = 0;
  constructor(readonly base: string, private readonly secrets: string[], perMinute = 100) { this.limiter = new RateLimiter(perMinute); }

  async call(method: string, path: string, opts: {token?: string; body?: unknown; form?: Record<string, string>; headers?: Record<string, string>} = {}): Promise<Res> {
    const wait = this.limiter.delayFor(Date.now());
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    const headers: Record<string, string> = {...(opts.headers ?? {})};
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    let body: BodyInit | undefined;
    if (opts.form) { const f = new FormData(); for (const [k, v] of Object.entries(opts.form)) f.append(k, v); body = f; }
    else if (opts.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.body); }
    const t0 = Date.now();
    this.requests++;
    let res: Res;
    try {
      const r = await fetch(this.base + path, {method, headers, body, signal: AbortSignal.timeout(20_000)});
      const text = await r.text();
      let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
      res = {status: r.status, json, text, ms: Date.now() - t0};
    } catch (e: any) {
      res = {status: 0, json: undefined, text: String(e?.message ?? e), ms: Date.now() - t0};
    }
    const sent = opts.body !== undefined ? summarize(opts.body, 120) : opts.form ? summarize(opts.form, 120) : '';
    this.trace.push(redact(`${method} ${path} ${sent ? `body=${sent} ` : ''}-> ${res.status} ${summarize(res.json ?? res.text, 160)}`, this.secrets));
    return res;
  }

  /** Redact then quote one call for a finding. */
  quote(label: string, method: string, path: string, res: Res, sent?: unknown): string {
    return redact(`${label}: ${method} ${path}${sent !== undefined ? ` body=${summarize(sent, 120)}` : ''} -> ${res.status} ${summarize(res.json ?? res.text, 200)}`, this.secrets);
  }
}

export async function signIn(http: Http, account: Account): Promise<Session> {
  const r = await http.call('POST', '/api/v1/usermanagement/auth/signin/', {body: {method: 'email', email: account.email, password: account.password}});
  const access = r.json?.tokens?.access ?? r.json?.access, refresh = r.json?.tokens?.refresh ?? r.json?.refresh;
  if (r.status !== 200 || !access) throw new Error(`sign-in failed for ${account.username}: ${r.status}`);
  return {account, access, refresh};
}

export const walletOf = async (http: Http, s: Session) => {
  const r = await http.call('GET', '/api/v1/usermanagement/wallet/wallet-info/', {token: s.access});
  return {diamonds: Number(r.json?.data?.diamonds), rupins: Number(r.json?.data?.rupins), status: r.status};
};

/** All ledger rows, newest page first, bounded to a few pages. */
export async function ledgerOf(http: Http, s: Session, maxPages = 5): Promise<any[]> {
  const rows: any[] = [];
  let path: string | null = '/api/v1/usermanagement/wallet/transaction-history/';
  for (let i = 0; i < maxPages && path; i++) {
    const r: Res = await http.call('GET', path, {token: s.access});
    const data = r.json?.results?.data ?? r.json?.results ?? [];
    if (Array.isArray(data)) rows.push(...data);
    const next: string | null = r.json?.next ?? null;
    path = next ? next.replace(/^https?:\/\/[^/]+/, '') : null;
  }
  return rows;
}

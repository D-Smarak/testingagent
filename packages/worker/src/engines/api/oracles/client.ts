import fs from 'node:fs';
import {RateLimiter, redact, summarize} from './matching.ts';
import {guardRequest} from './guard.ts';

export type Account = {role: 'user' | 'host' | 'seller'; username: string; email: string; password: string; id: number; diamonds?: number; rupins?: number};
export type Session = {account: Account; access: string; refresh: string};
export type Res = {status: number; json: any; text: string; ms: number};

/**
 * Script mode only (`scripts/w11/run-oracles.ts`): the accounts file is read at runtime and never copied anywhere.
 * The worker engine never reads it; it builds accounts from the environment's account refs.
 */
export function loadAccounts(file: string): Account[] {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(raw) || raw.length < 6) throw new Error('expected the 6 W11 test accounts');
  return raw as Account[];
}

export const ORACLE_ROLES = ['user1', 'user2', 'host1', 'host2', 'seller1', 'seller2'] as const;

/** Accounts from credentials resolved through the broker: environment role -> {email, password, id?}. */
export function accountsFromCredentials(found: Record<string, Record<string, string>>): Account[] {
  return ORACLE_ROLES.map(role => {
    const c = found[role];
    if (!c?.email || !c?.password) throw new Error(`account ${role} has no email/password`);
    return {role: role.replace(/\d+$/, '') as Account['role'], username: `ta_w11_${role}`, email: c.email, password: c.password, id: Number(c.id) || 0};
  });
}

/** Keep every credential that was ever loaded out of reports. */
export const secretsOf = (accounts: Account[], extra: string[] = []) => [...accounts.flatMap(a => [a.password, a.email]), ...extra];

/**
 * One shared HTTP client: every call goes through a ≤ `perMinute` limiter (W11 rule: 120/min per device) and is recorded as a
 * redacted trace line, so a finding can quote the exact request it came from.
 */
export const MAX_PER_MINUTE = 100;
export const MAX_CONCURRENCY = 5;
type CallOpts = {token?: string; body?: unknown; form?: Record<string, string>; headers?: Record<string, string>};

export class Http {
  readonly trace: string[] = [];
  /** Calls the request guard refused (reported, never sent). */
  readonly refused: string[] = [];
  private readonly limiter: RateLimiter;
  private inFlight = 0;
  private readonly waiting: Array<() => void> = [];
  requests = 0;
  /** Rate is capped at 100/min and concurrency at 5 whatever the caller asks for. */
  constructor(readonly base: string, private readonly secrets: string[], perMinute = MAX_PER_MINUTE, private readonly hooks: {signal?: AbortSignal; beforeCall?: () => void} = {}) {
    this.limiter = new RateLimiter(Math.max(1, Math.min(MAX_PER_MINUTE, perMinute)));
  }

  private async slot<T>(run: () => Promise<T>): Promise<T> {
    while (this.inFlight >= MAX_CONCURRENCY) await new Promise<void>(r => this.waiting.push(r));
    this.inFlight++;
    try { return await run(); } finally { this.inFlight--; this.waiting.shift()?.(); }
  }

  async call(method: string, path: string, opts: CallOpts = {}): Promise<Res> {
    const verdict = guardRequest(method, path);
    if (!verdict.ok) {
      this.refused.push(`${verdict.code}: ${verdict.reason}`);
      this.trace.push(`${method} ${path} -> refused by guard (${verdict.code})`);
      return {status: 0, json: undefined, text: `refused by request guard: ${verdict.code}`, ms: 0};
    }
    return this.slot(() => this.send(method, path, opts));
  }

  private async send(method: string, path: string, opts: CallOpts): Promise<Res> {
    this.hooks.signal?.throwIfAborted();
    this.hooks.beforeCall?.();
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
      const r = await fetch(this.base + path, {method, headers, body, signal: this.hooks.signal ? AbortSignal.any([this.hooks.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)});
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
  if (!account.id) {
    let claim: unknown;
    try { claim = JSON.parse(Buffer.from(String(access).split('.')[1], 'base64url').toString('utf8')).user_id; } catch { /* not a JWT */ }
    account.id = Number(r.json?.user?.id ?? r.json?.data?.user?.id ?? r.json?.user_id ?? claim) || 0;
  }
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

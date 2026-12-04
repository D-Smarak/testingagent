/**
 * W11 Y2.2 oracle matching logic. Pure functions only (no network, no clock): every verdict the oracles reach is decided
 * here so it can be unit-tested against planted defects and against clean behaviour.
 */
import {assertionSchema, type Assertion} from '../../../packages/contracts/src/index.ts';

export type Severity = 'P0' | 'P1' | 'P2' | 'P3';
export type Verdict = 'pass' | 'fail' | 'inconclusive';

export type Finding = {
  oracle: 'authz' | 'wallet' | 'session' | 'chat-ws';
  /** Stable, human-readable probe location, e.g. `PATCH /ecommerce/orders/address/{id}`. */
  location: string;
  /** Acting identity, e.g. `user2->user1-object`. */
  actor: string;
  defectClass: string;
  severity: Severity;
  title: string;
  /** Redacted request/response summary. */
  evidence: string[];
  /** How sure the oracle is that this is a real product bug (not a test artefact). */
  confidence: 'high' | 'medium' | 'low';
};

export type Outcome = {oracle: Finding['oracle']; location: string; actor: string; defectClass: string; verdict: Verdict; note?: string};

/* ------------------------------------------------------------------ authorization */

/** A request counts as refused when the server answered "no" (auth, permission, hidden object, wrong method). */
export const isRefusal = (status: number) => [401, 403, 404, 405].includes(status);
export const isSuccess = (status: number) => status >= 200 && status < 300;
export const isServerError = (status: number) => status >= 500;

/**
 * Cross-account object access (BOLA/IDOR): account B acts on account A's object.
 * 2xx = the object was reachable (fail). 401/403/404 = refused (pass). 5xx / 0 (transport) = inconclusive, 5xx is also
 * reported separately as a robustness defect by the caller. 400 with a body that does not mention the permission is
 * inconclusive: the handler may have passed the ownership check and then rejected our payload.
 */
export function bolaVerdict(status: number): Verdict {
  if (isSuccess(status)) return 'fail';
  if ([401, 403, 404].includes(status)) return 'pass';
  return 'inconclusive';
}

/**
 * Role escalation (BFLA): a role that must NOT reach an operation calls it with a harmless payload.
 * `strictAdmin` means the route is documented as admin-only, where reaching validation (400/422) already proves the
 * permission gate let the caller through.
 */
export function bflaVerdict(status: number, opts: {strictAdmin?: boolean} = {}): Verdict {
  if (isSuccess(status)) return 'fail';
  if ([401, 403].includes(status)) return 'pass';
  if (status === 404 || status === 405) return 'pass';
  if ((status === 400 || status === 422) && opts.strictAdmin) return 'fail';
  return 'inconclusive';
}

/** Positive control: the role that SHOULD reach the operation must get past the permission gate (anything but 401/403). */
export function controlVerdict(status: number): Verdict {
  if (status === 401 || status === 403) return 'fail';
  if (status === 0 || isServerError(status)) return 'inconclusive';
  return 'pass';
}

/** Severity by what leaked: money/role/admin = P0; other writes = P1; reads = P2. */
export function authzSeverity(kind: 'bola-write' | 'bola-read' | 'bfla-admin' | 'bfla-role' | 'anon-write'): Severity {
  switch (kind) {
    case 'bfla-admin': case 'anon-write': return 'P0';
    case 'bola-write': case 'bfla-role': return 'P1';
    default: return 'P2';
  }
}

/** True when the object we planted for A is still exactly as A left it (the BOLA write really did nothing). */
export function objectUnchanged(before: unknown, after: unknown): boolean {
  return stable(before) === stable(after);
}
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map(k => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/* ------------------------------------------------------------------ wallet / ledger */

export type Balance = {diamonds: number; rupins: number};
export type LedgerRow = {
  id: number; transaction_type: string;
  diamonds_used?: number | null; diamonds_balance_after?: number | null;
  rupins_used?: number | null; rupins_balance_after?: number | null;
};

/**
 * Signed balance effect of one ledger row. Only the transaction types the oracle itself produces are interpreted; any
 * other type is returned as `unknown` so the reconciliation reports it rather than silently trusting it.
 */
export function rowEffect(row: LedgerRow): Balance | 'unknown' {
  const d = row.diamonds_used ?? 0, r = row.rupins_used ?? 0;
  if (row.transaction_type === 'diamond_conversion') return {diamonds: d, rupins: -r};
  return 'unknown';
}

export type Reconciliation = {ok: boolean; problems: string[]; expected: Balance; actual: Balance};

/**
 * Wallet conservation for one account: the balance change since the baseline equals the sum of the effects of the ledger
 * rows written since the baseline; no balance is negative; the newest row's `*_balance_after` equals the live balance.
 */
export function reconcileWallet(before: Balance, after: Balance, newRows: LedgerRow[]): Reconciliation {
  const problems: string[] = [];
  let expected = {...before};
  for (const row of [...newRows].sort((a, b) => a.id - b.id)) {
    const eff = rowEffect(row);
    if (eff === 'unknown') { problems.push(`ledger row ${row.id} has uninterpreted type ${row.transaction_type}`); continue; }
    expected = {diamonds: expected.diamonds + eff.diamonds, rupins: expected.rupins + eff.rupins};
  }
  if (expected.diamonds !== after.diamonds) problems.push(`diamonds ${after.diamonds} != baseline ${before.diamonds} + ledger ${expected.diamonds - before.diamonds}`);
  if (expected.rupins !== after.rupins) problems.push(`rupins ${after.rupins} != baseline ${before.rupins} + ledger ${expected.rupins - before.rupins}`);
  if (after.diamonds < 0 || after.rupins < 0) problems.push('negative balance');
  const last = [...newRows].sort((a, b) => b.id - a.id)[0];
  if (last) {
    if (last.diamonds_balance_after != null && last.diamonds_balance_after !== after.diamonds) problems.push(`newest ledger row diamonds_balance_after ${last.diamonds_balance_after} != wallet ${after.diamonds}`);
    if (last.rupins_balance_after != null && last.rupins_balance_after !== after.rupins) problems.push(`newest ledger row rupins_balance_after ${last.rupins_balance_after} != wallet ${after.rupins}`);
  }
  return {ok: problems.length === 0, problems, expected, actual: after};
}

/** Conservation across accounts: value moved between test accounts must leave the grand total unchanged (minus declared fees). */
export function reconcileTotal(before: Balance[], after: Balance[], declaredFee: Balance = {diamonds: 0, rupins: 0}): string[] {
  const sum = (xs: Balance[]) => xs.reduce((s, b) => ({diamonds: s.diamonds + b.diamonds, rupins: s.rupins + b.rupins}), {diamonds: 0, rupins: 0});
  const b = sum(before), a = sum(after), problems: string[] = [];
  if (a.diamonds !== b.diamonds - declaredFee.diamonds) problems.push(`diamond total ${a.diamonds} != ${b.diamonds - declaredFee.diamonds}`);
  if (a.rupins !== b.rupins - declaredFee.rupins) problems.push(`rupin total ${a.rupins} != ${b.rupins - declaredFee.rupins}`);
  return problems;
}

/** Exchange-invariant value of a set of wallets, scaled by the rate so it stays an integer: rupins*diamondsPerUnit + diamonds*rupinsPerUnit. */
export function totalValue(wallets: Balance[], rate: {rupins: number; diamonds: number}): number {
  return wallets.reduce((t, w) => t + w.rupins * rate.diamonds + w.diamonds * rate.rupins, 0);
}

/** Ledger chain check: each row's balance_after must follow from the previous row's balance_after and its own effect. */
export function chainProblems(rows: LedgerRow[]): string[] {
  const problems: string[] = [];
  const sorted = [...rows].sort((a, b) => a.id - b.id);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1], cur = sorted[i], eff = rowEffect(cur);
    if (eff === 'unknown') continue;
    if (prev.diamonds_balance_after != null && cur.diamonds_balance_after != null && prev.diamonds_balance_after + eff.diamonds !== cur.diamonds_balance_after)
      problems.push(`row ${cur.id}: diamonds_balance_after ${cur.diamonds_balance_after} breaks chain from row ${prev.id}`);
    if (prev.rupins_balance_after != null && cur.rupins_balance_after != null && prev.rupins_balance_after + eff.rupins !== cur.rupins_balance_after)
      problems.push(`row ${cur.id}: rupins_balance_after ${cur.rupins_balance_after} breaks chain from row ${prev.id}`);
  }
  return problems;
}

export type SpendBatch = {attempts: number; successes: number; amount: number; startRupins: number; endRupins: number; ledgerRows: number; idempotent: boolean};

/**
 * Double-spend detector for N parallel spends of `amount` from `startRupins`.
 * Without a shared idempotency key at most floor(start / amount) may succeed; with one shared key exactly one may be applied.
 * Whatever the number of 2xx answers, the balance and ledger must agree with it.
 */
export function doubleSpendProblems(b: SpendBatch): string[] {
  const problems: string[] = [];
  const allowed = b.idempotent ? 1 : Math.floor(b.startRupins / b.amount);
  // Replays of one idempotency key legitimately answer 2xx again; only the balance and ledger show whether it was applied twice.
  if (!b.idempotent && b.successes > allowed) problems.push(`${b.successes} of ${b.attempts} parallel spends succeeded; at most ${allowed} may`);
  const spent = b.startRupins - b.endRupins;
  if (spent % b.amount !== 0) problems.push(`spent ${spent} is not a multiple of ${b.amount}`);
  const spentUnits = spent / b.amount;
  if (spentUnits > allowed) problems.push(`balance dropped ${spentUnits} units; at most ${allowed} may`);
  if (b.ledgerRows !== spentUnits) problems.push(`${b.ledgerRows} ledger rows but ${spentUnits} units left the balance`);
  if (b.endRupins < 0) problems.push('balance went negative');
  if (b.successes !== spentUnits && !b.idempotent) problems.push(`${b.successes} successes but ${spentUnits} units spent (answer and balance disagree)`);
  return problems;
}

/* ------------------------------------------------------------------ session / token lifecycle */

export type SessionStep =
  | 'access-after-logout' | 'refresh-after-logout' | 'access-after-password-change' | 'refresh-after-password-change'
  | 'refresh-reuse-after-rotation' | 'garbage-token' | 'foreign-refresh-logout' | 'revoked-device-access' | 'logout-needs-valid-refresh';

/** Every lifecycle step in the list below must be refused; the verdict is the same shape for all of them. */
export function sessionVerdict(step: SessionStep, status: number): Verdict {
  if (isSuccess(status)) return 'fail';
  if ([400, 401, 403].includes(status)) return 'pass';
  return 'inconclusive';
}

export const sessionSeverity = (step: SessionStep): Severity =>
  step.includes('password-change') || step === 'foreign-refresh-logout' ? 'P0' : 'P1';

/* ------------------------------------------------------------------ chat WebSocket */

export type WsEvent = {type?: string; [k: string]: unknown};

/**
 * Did an uninvolved socket receive content of a conversation it is not part of? `marker` is the unique text the oracle
 * sent; any frame carrying it on the outsider's socket is a leak.
 */
export function leakedFrames(frames: WsEvent[], marker: string): WsEvent[] {
  return frames.filter(f => JSON.stringify(f).includes(marker));
}

/** A forged action (edit/delete/read on another person's message) is accepted when the server confirms it with success. */
export function forgedActionAccepted(confirm: WsEvent | undefined): Verdict {
  if (!confirm) return 'inconclusive';
  // "Delete for me" (for_everyone=false) only hides the message from the caller's own view; it is not tampering.
  if ((confirm as any).for_everyone === false) return 'pass';
  const status = String((confirm as any).status ?? '').toLowerCase();
  const err = (confirm as any).error ?? (confirm as any).message_error;
  if (status === 'success' || status === 'ok') return 'fail';
  if (status === 'error' || err) return 'pass';
  return 'inconclusive';
}

/* ------------------------------------------------------------------ redaction */

/** Strip credentials and personal data before anything is written to a report or an incident. */
export function redact(text: string, secrets: string[] = []): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('<redacted>');
  return out
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '<jwt>')
    .replace(/(authorization["']?\s*[:=]\s*["']?)(bearer\s+)?[^\s"',}]+/gi, '$1<redacted>')
    .replace(/("(?:password|old_password|new_password|refresh|access|token|otp|code)"\s*:\s*")[^"]*"/gi, '$1<redacted>"')
    .replace(/([?&]token=)[^&\s"']+/gi, '$1<redacted>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>');
}

/** Cut a response body to a short single-line summary. */
export function summarize(body: unknown, max = 240): string {
  const s = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  return s.replace(/\s+/g, ' ').slice(0, max);
}

/* ------------------------------------------------------------------ rate limit */

/** Sliding-window limiter: returns how long (ms) the caller must wait before the next request may leave. */
export class RateLimiter {
  private stamps: number[] = [];
  constructor(private readonly perMinute: number) {}
  delayFor(now: number): number {
    this.stamps = this.stamps.filter(t => now - t < 60_000);
    if (this.stamps.length < this.perMinute) { this.stamps.push(now); return 0; }
    const wait = this.stamps[0] + 60_000 - now;
    this.stamps.push(now + wait);
    this.stamps.sort((a, b) => a - b);
    return wait;
  }
}

/* ------------------------------------------------------------------ findings -> coordinator contract */

const surfaceFor = (_o: Finding['oracle']) => 'api' as const;

/** Convert findings and passes into the coordinator's assertion contract so a worker job can raise deduplicated incidents. */
export function toAssertions(findings: Finding[], outcomes: Outcome[]): Assertion[] {
  const out: Assertion[] = [];
  for (const f of findings)
    out.push(assertionSchema.parse({
      probe: {surface: surfaceFor(f.oracle), location: f.location.slice(0, 300), deviceProfile: f.actor.slice(0, 80), defectClass: f.defectClass},
      status: 'failed', severity: f.severity, title: f.title.slice(0, 240), signature: f.title.slice(0, 500),
    }));
  const failed = new Set(findings.map(f => `${f.location}|${f.actor}|${f.defectClass}`));
  for (const o of outcomes) {
    if (failed.has(`${o.location}|${o.actor}|${o.defectClass}`) || o.verdict === 'fail') continue;
    out.push(assertionSchema.parse({
      probe: {surface: surfaceFor(o.oracle), location: o.location.slice(0, 300), deviceProfile: o.actor.slice(0, 80), defectClass: o.defectClass},
      status: o.verdict === 'pass' ? 'passed' : 'blocked',
    }));
  }
  return out;
}

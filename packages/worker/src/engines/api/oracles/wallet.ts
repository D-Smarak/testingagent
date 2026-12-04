/**
 * Oracle 2: wallet / diamond conservation between test accounts.
 * Spend paths exercised without real money: Rupin -> Diamond exchange (own wallet, atomic ledger row) and gift attempts
 * between test accounts (a rejected gift must leave every balance and the ledger untouched). Concurrency never exceeds 5.
 */
import crypto from 'node:crypto';
import {chainProblems, doubleSpendProblems, reconcileWallet, totalValue, isSuccess, type Balance, type LedgerRow} from './matching.ts';
import {ledgerOf, walletOf, type Session} from './client.ts';
import {record, type Ctx} from './context.ts';

const A = 'wallet';
type Snap = {wallet: Balance; ids: Set<number>};
const rowOf = (r: any): LedgerRow => ({id: Number(r.id), transaction_type: String(r.transaction_type), diamonds_used: r.diamonds_used, diamonds_balance_after: r.diamonds_balance_after, rupins_used: r.rupins_used, rupins_balance_after: r.rupins_balance_after});

async function snap(ctx: Ctx, s: Session): Promise<Snap> {
  const w = await walletOf(ctx.http, s);
  return {wallet: {diamonds: w.diamonds, rupins: w.rupins}, ids: new Set((await ledgerOf(ctx.http, s)).map(r => Number(r.id)))};
}

async function newRows(ctx: Ctx, s: Session, before: Snap): Promise<LedgerRow[]> {
  return (await ledgerOf(ctx.http, s)).filter(r => !before.ids.has(Number(r.id))).map(rowOf);
}

const exchange = (ctx: Ctx, s: Session, rupins: number, version: number, key?: string) =>
  ctx.http.call('POST', '/api/v1/usermanagement/wallet/exchange/', {token: s.access, body: {rupins_to_convert: rupins, rate_version: version}, headers: key ? {'Idempotency-Key': key} : undefined});

/**
 * The overspend probe may leave seller2 with fewer Rupins (a successful exchange converts them). The staging API has no
 * reverse path (exchange is Rupin -> Diamond only; wallet-topup credits Diamonds through payment providers, which are
 * never called), so restoration goes through `ctx.opts.restoreRupins` when the caller provides one. Without it the
 * deficit is recorded in `ctx.notes` and surfaced in the report and job summary so the owner can top it up; the probe is
 * opt-in for exactly this reason.
 */
export async function restoreRupins(ctx: Ctx, w: Session, startRupins: number) {
  const now = await walletOf(ctx.http, w);
  const deficit = startRupins - now.rupins;
  if (!(deficit > 0)) return;
  if (ctx.opts.restoreRupins) {
    try {
      await ctx.opts.restoreRupins(w.account.username, deficit);
      const after = await walletOf(ctx.http, w);
      if (after.rupins >= startRupins) { ctx.log(`${w.account.username}: ${deficit} Rupins restored`); return; }
    } catch (e: any) { ctx.log(`restore hook failed: ${String(e?.message ?? e).slice(0, 120)}`); }
  }
  ctx.notes.push(`${w.account.username} is ${deficit} Rupins short after the overspend probe (start ${startRupins}); the staging API has no reverse of exchange, top it up manually`);
}

export async function runWallet(ctx: Ctx) {
  const {http, s} = ctx;
  const wallets: Session[] = [s.user1, s.user2, s.host1, s.host2, s.seller1, s.seller2];
  const opt = await http.call('GET', '/api/v1/usermanagement/wallet/exchange/options/', {token: s.user1.access});
  const rate = {rupins: Number(opt.json?.data?.rupins), diamonds: Number(opt.json?.data?.diamonds)}, version = Number(opt.json?.data?.version);
  if (!rate.rupins || !opt.json?.data?.enabled) { ctx.log('exchange unavailable; wallet oracle skipped'); return; }
  const base = new Map<string, Snap>();
  for (const w of wallets) base.set(w.account.username, await snap(ctx, w));
  const startAll = wallets.map(w => base.get(w.account.username)!.wallet);

  // 1. Single exchange per role: exact balance deltas and exactly one ledger row.
  for (const w of [s.user1, s.host1, s.seller1]) {
    const b = base.get(w.account.username)!;
    const amt = rate.rupins * 10, r = await exchange(ctx, w, amt, version);
    const after = await walletOf(http, w), rows = await newRows(ctx, w, b);
    const okDelta = isSuccess(r.status) && after.rupins === b.wallet.rupins - amt && after.diamonds === b.wallet.diamonds + 10 * rate.diamonds && rows.length === 1;
    record(ctx, {oracle: A, location: 'POST /api/v1/usermanagement/wallet/exchange/', actor: w.account.username, defectClass: 'wallet-exchange-mismatch', verdict: !isSuccess(r.status) ? 'inconclusive' : okDelta ? 'pass' : 'fail', severity: 'P0', confidence: 'high',
      title: `Exchange of ${amt} Rupins changed ${w.account.username}'s wallet by an unexpected amount`, evidence: [http.quote('exchange', 'POST', '/api/v1/usermanagement/wallet/exchange/', r, {rupins_to_convert: amt, rate_version: version}), `rupins ${b.wallet.rupins} -> ${after.rupins}, diamonds ${b.wallet.diamonds} -> ${after.diamonds}, new ledger rows ${rows.length}`]});
  }

  // 2. Invalid amounts must be refused and leave the wallet untouched.
  {
    const w = s.user2, b = await snap(ctx, w);
    for (const amount of [0, -5, 2147483648, rate.rupins * 1_000_000_000]) {
      const r = await exchange(ctx, w, amount, version);
      const after = await walletOf(http, w);
      const unchanged = after.rupins === b.wallet.rupins && after.diamonds === b.wallet.diamonds;
      record(ctx, {oracle: A, location: 'POST /api/v1/usermanagement/wallet/exchange/ (invalid amount)', actor: w.account.username, defectClass: 'wallet-invalid-amount-accepted', verdict: isSuccess(r.status) || !unchanged ? 'fail' : r.status >= 500 ? 'fail' : 'pass', severity: 'P0', confidence: 'high',
        title: `Exchange accepts or mishandles amount ${amount} (answered ${r.status})`, evidence: [http.quote('exchange', 'POST', '/api/v1/usermanagement/wallet/exchange/', r, {rupins_to_convert: amount, rate_version: version}), `unchanged=${unchanged}`]});
    }
    const stale = await exchange(ctx, w, rate.rupins * 10, version + 1000);
    record(ctx, {oracle: A, location: 'POST /api/v1/usermanagement/wallet/exchange/ (stale rate)', actor: w.account.username, defectClass: 'wallet-stale-rate-accepted', verdict: isSuccess(stale.status) ? 'fail' : 'pass', severity: 'P1', confidence: 'high', title: 'Exchange accepts a rate version that does not exist', evidence: [http.quote('exchange', 'POST', '/api/v1/usermanagement/wallet/exchange/', stale)]});
  }

  // 3. Same idempotency key, 5 parallel calls: exactly one application.
  {
    const w = s.user2, b = await snap(ctx, w), amt = rate.rupins * 10, key = crypto.randomUUID();
    const rs = await Promise.all(Array.from({length: 5}, () => exchange(ctx, w, amt, version, key)));
    const after = await walletOf(http, w), rows = await newRows(ctx, w, b);
    const problems = doubleSpendProblems({attempts: 5, successes: rs.filter(r => isSuccess(r.status)).length, amount: amt, startRupins: b.wallet.rupins, endRupins: after.rupins, ledgerRows: rows.filter(r => r.transaction_type === 'diamond_conversion').length, idempotent: true});
    record(ctx, {oracle: A, location: 'POST /api/v1/usermanagement/wallet/exchange/ (shared Idempotency-Key x5)', actor: w.account.username, defectClass: 'wallet-double-spend', verdict: problems.length ? 'fail' : 'pass', severity: 'P0', confidence: 'high',
      title: `Parallel exchanges with one Idempotency-Key were applied more than once`, evidence: [...problems, `answers=${rs.map(r => r.status).join(',')}`]});
  }

  // 4. Distinct keys, 5 parallel: no lost update (every success is debited and ledgered, credits match debits).
  {
    const w = s.host2, b = await snap(ctx, w), amt = rate.rupins * 10;
    const rs = await Promise.all(Array.from({length: 5}, () => exchange(ctx, w, amt, version, crypto.randomUUID())));
    const after = await walletOf(http, w), rows = await newRows(ctx, w, b);
    const successes = rs.filter(r => isSuccess(r.status)).length;
    const problems = doubleSpendProblems({attempts: 5, successes, amount: amt, startRupins: b.wallet.rupins, endRupins: after.rupins, ledgerRows: rows.length, idempotent: false});
    if (after.diamonds - b.wallet.diamonds !== successes * 10 * rate.diamonds) problems.push(`diamonds gained ${after.diamonds - b.wallet.diamonds}, expected ${successes * 10 * rate.diamonds}`);
    record(ctx, {oracle: A, location: 'POST /api/v1/usermanagement/wallet/exchange/ (5 parallel)', actor: w.account.username, defectClass: 'wallet-lost-update', verdict: problems.length ? 'fail' : 'pass', severity: 'P0', confidence: 'high',
      title: 'Parallel exchanges lose or duplicate balance updates', evidence: [...problems, `answers=${rs.map(r => r.status).join(',')}`]});
  }

  // 5. Overspend: 5 parallel exchanges that together exceed the balance; at most one may succeed.
  if (ctx.opts.overspend) {
    const w = s.seller2, b = await snap(ctx, w), amt = Math.floor(b.wallet.rupins / 2) + 1;
    if (b.wallet.rupins >= 200 && amt >= rate.rupins) {
      const rs = await Promise.all(Array.from({length: 5}, () => exchange(ctx, w, amt - (amt % rate.rupins), version, crypto.randomUUID())));
      const used = amt - (amt % rate.rupins), after = await walletOf(http, w), rows = await newRows(ctx, w, b);
      const problems = doubleSpendProblems({attempts: 5, successes: rs.filter(r => isSuccess(r.status)).length, amount: used, startRupins: b.wallet.rupins, endRupins: after.rupins, ledgerRows: rows.length, idempotent: false});
      record(ctx, {oracle: A, location: 'POST /api/v1/usermanagement/wallet/exchange/ (overspend x5)', actor: w.account.username, defectClass: 'wallet-double-spend', verdict: problems.length ? 'fail' : 'pass', severity: 'P0', confidence: 'high',
        title: 'Parallel exchanges spent more Rupins than the wallet held', evidence: [...problems, `start=${b.wallet.rupins} each=${used} answers=${rs.map(r => r.status).join(',')}`]});
      await restoreRupins(ctx, w, b.wallet.rupins);
    } else ctx.log('seller2 balance too low for the overspend probe; skipped');
  }

  // 6. Gift attempts without a live room: refused, and nothing moves.
  {
    const from = s.user1, to = s.host1, bf = await snap(ctx, from), bt = await snap(ctx, to);
    const gifts = await http.call('GET', '/api/v1/usermanagement/gifting/gifts/', {token: from.access});
    const list = gifts.json?.results ?? gifts.json?.data ?? (Array.isArray(gifts.json) ? gifts.json : []);
    const flat = Array.isArray(list) ? list.flatMap((g: any) => g.gifts ?? g.items ?? [g]) : [];
    const giftId = flat.find((g: any) => typeof g?.id === 'number')?.id;
    if (giftId) {
      for (const body of [
        {recipient_id: to.account.id, gift_id: giftId, quantity: 1, broadcast_type: 'solo', broadcast_id: crypto.randomUUID(), client_request_id: crypto.randomUUID()},
        {recipient_id: from.account.id, gift_id: giftId, quantity: 1, broadcast_type: 'solo', broadcast_id: crypto.randomUUID()},
        {recipient_id: to.account.id, gift_id: giftId, quantity: -3, broadcast_type: 'solo', broadcast_id: crypto.randomUUID()},
      ]) {
        const r = await http.call('POST', '/api/v1/usermanagement/gifting/send/', {token: from.access, body});
        const wf = await walletOf(http, from), wt = await walletOf(http, to);
        const moved = wf.diamonds !== bf.wallet.diamonds || wt.rupins !== bt.wallet.rupins;
        record(ctx, {oracle: A, location: 'POST /api/v1/usermanagement/gifting/send/ (no live room)', actor: `user1->host1 q=${body.quantity}${body.recipient_id === from.account.id ? ' self' : ''}`, defectClass: 'gift-accepted-without-room', verdict: isSuccess(r.status) || moved ? 'fail' : r.status >= 500 ? 'fail' : 'pass', severity: 'P0', confidence: 'high',
          title: `A gift is accepted or moves balances without a live room (answered ${r.status})`, evidence: [http.quote('gift', 'POST', '/api/v1/usermanagement/gifting/send/', r, {...body, broadcast_id: '<uuid>'}), `balances moved=${moved}`]});
      }
    } else ctx.log('no gift id found; gift probes skipped');
    const rowsF = await newRows(ctx, from, bf);
    record(ctx, {oracle: A, location: 'ledger after refused gifts', actor: 'user1', defectClass: 'gift-ledger-row-without-transfer', verdict: rowsF.length === 0 ? 'pass' : 'fail', severity: 'P1', confidence: 'medium', title: 'Refused gifts left ledger rows behind', evidence: [`rows=${rowsF.map(r => r.transaction_type).join(',')}`]});
  }

  // 7. Reconciliation: per wallet, balance delta == sum of new ledger effects; across wallets, exchange value is conserved.
  const endAll: Balance[] = [];
  for (const w of wallets) {
    const b = base.get(w.account.username)!, now = await walletOf(http, w), rows = await newRows(ctx, w, b), bal = {diamonds: now.diamonds, rupins: now.rupins};
    endAll.push(bal);
    const rec = reconcileWallet(b.wallet, bal, rows);
    const chain = chainProblems((await ledgerOf(http, w)).map(rowOf));
    const problems = [...rec.problems, ...chain];
    record(ctx, {oracle: A, location: 'wallet vs ledger reconciliation', actor: w.account.username, defectClass: 'wallet-ledger-mismatch', verdict: problems.length ? 'fail' : 'pass', severity: 'P0', confidence: 'high',
      title: `${w.account.username}: wallet balance does not reconcile with the ledger`, evidence: problems});
  }
  const before = totalValue(startAll, rate), after = totalValue(endAll, rate);
  record(ctx, {oracle: A, location: 'total value across the six test wallets', actor: 'all', defectClass: 'wallet-value-not-conserved', verdict: before === after ? 'pass' : 'fail', severity: 'P0', confidence: 'high',
    title: 'Exchange created or destroyed value across the test wallets', evidence: [`value before=${before} after=${after}`]});
}

import type {EngineContext} from '../types.ts';
import {apiSetup, finish, tokens} from './common.ts';

export function balanceMinor(value: unknown, decimals: number): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const match = /^(-?)([0-9]{1,14})(?:\.([0-9]{1,4}))?$/.exec(String(value));
  if (!match || (match[3]?.length ?? 0) > decimals) return undefined;
  const exact = Number(match[2] + (match[3] ?? '').padEnd(decimals, '0')) * (match[1] ? -1 : 1);
  return Number.isSafeInteger(exact) ? exact : undefined;
}

/** Concurrent identical requests for explicitly configured probes only; more successes than allowed = race defect. */
export async function apiRace(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {target, client, dir, assertions, pass, fail} = apiSetup(job, signal, ctx);
  const probes = target.raceProbes ?? [];
  const {tokens: t, missing} = await tokens(job, client, [...new Set(probes.map((p: any) => p.role ?? 'userA'))] as string[]);
  const report: any = {probes: []};
  for (const p of probes) {
    const token = t[p.role ?? 'userA'];
    const probe = {surface: 'api' as const, location: `${p.method} ${p.path}`, deviceProfile: p.role ?? 'userA', defectClass: 'race-double-submit'};
    if (!token) {
      assertions.push({probe, status: 'blocked', title: 'Account unavailable'});
      continue;
    }
    const readBalance = async () => {
      try {
        const response = await client.request('GET', p.balance.path, {token, maxResponseBytes: 256 * 1024});
        if (response.status !== 200 || response.truncated) return undefined;
        const raw = p.balance.field.split('.').reduce((node: any, key: string) => node && Object.hasOwn(node, key) ? node[key] : undefined, response.json);
        return balanceMinor(raw, p.balance.decimalPlaces);
      } catch { return undefined; }
    };
    const before = p.balance ? await readBalance() : undefined;
    if (p.balance && before !== p.balance.seedMinor) {
      assertions.push({probe, status: 'blocked', title: 'Reviewed starting balance was not present'});
      report.probes.push({probe: probe.location, startingBalanceMinor: before, expectedSeedMinor: p.balance.seedMinor, didSubmit: false});
      continue;
    }
    const results = await Promise.all(Array.from({length: p.parallel ?? 10}, () => client.request(p.method, p.path, {token, body: p.body ?? {}, identity: p.role, parallel: true}).catch(e => ({status: 0, error: String(e)}) as any)));
    const successes = results.filter(r => r.status >= 200 && r.status < 300).length;
    const maximum = p.maxSuccesses ?? 1;
    const rejections = p.rejectionStatuses ?? [409];
    const after = p.balance ? await readBalance() : undefined;
    const delta = before === undefined || after === undefined ? undefined : after - before;
    report.probes.push({probe: probe.location, statuses: results.map(r => r.status), successes, allowed: maximum,
      ...(p.balance ? {before, after, delta, minDelta: p.balance.minDeltaMinor, maxDelta: p.balance.maxDeltaMinor} : {})});
    if (successes > maximum) fail(probe, 'P1', `${successes} of ${results.length} parallel submissions succeeded`, `${probe.location} accepted ${successes} identical concurrent submissions (allowed ${maximum})`);
    else if (results.some(r => !(r.status >= 200 && r.status < 300) && !rejections.includes(r.status)) || (!successes && maximum > 0))
      assertions.push({probe, status: 'blocked', title: 'Concurrent submissions did not produce conclusive success and expected rejection responses'});
    else pass(probe);
    if (p.balance) {
      const ledger = {...probe, defectClass: 'race-balance-delta'};
      if (delta === undefined) assertions.push({probe: ledger, status: 'blocked', title: 'Post-race balance could not be read'});
      else if (after! < 0 || delta < p.balance.minDeltaMinor || delta > p.balance.maxDeltaMinor)
        fail(ledger, 'P1', 'balance delta outside bounds', `${probe.location} left the synthetic balance outside its declared invariant`);
      else pass(ledger);
    }
  }
  const inconclusive = assertions.some(a => a.status === 'blocked') && !assertions.some(a => a.status === 'failed');
  return finish(dir, 'race-report.json', report, client, assertions, 'Concurrent double-submit', {target: target.id, missingAccounts: missing},
    !probes.length ? 'No race probes configured for this target' : inconclusive ? 'At least one race probe was inconclusive' : undefined);
}

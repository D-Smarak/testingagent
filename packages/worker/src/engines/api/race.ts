import type {EngineContext} from '../types.ts';
import {apiSetup, finish, tokens} from './common.ts';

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
    const results = await Promise.all(Array.from({length: p.parallel ?? 10}, () => client.request(p.method, p.path, {token, body: p.body ?? {}, identity: p.role, parallel: true}).catch(e => ({status: 0, error: String(e)}) as any)));
    const successes = results.filter(r => r.status >= 200 && r.status < 300).length;
    report.probes.push({probe: probe.location, statuses: results.map(r => r.status), successes, allowed: p.maxSuccesses ?? 1});
    if (successes > (p.maxSuccesses ?? 1)) fail(probe, 'P1', `${successes} of ${results.length} parallel submissions succeeded`, `${probe.location} accepted ${successes} identical concurrent submissions (allowed ${p.maxSuccesses ?? 1})`);
    else pass(probe);
  }
  return finish(dir, 'race-report.json', report, client, assertions, 'Concurrent double-submit', {target: target.id, missingAccounts: missing}, !probes.length ? 'No race probes configured for this target' : undefined);
}

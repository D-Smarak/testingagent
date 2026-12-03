// W10 X8 — named, reviewed backend probes for the fixture scenarios (`fixtures/ta-bench-mobile/scenarios/`), against
// `ta-bench-social` on loopback. They implement the orchestrator's `ScenarioBackend`: values only, never tokens.
//
// Each probe signs in as the scenario role's own synthetic account (documented fixture credentials, not secrets) and
// reads one value. Side effects, reviewed:
//  - `thread-messages` lists a thread, which marks the probing account's *incoming* messages read (fixture rule MSG-3).
//    Scenarios probe it as the sender only, so the sender's own messages keep their status.
//  - every other probe is a plain GET with no side effect on clean builds.
import type {ScenarioBackend} from '../../packages/worker/src/engines/scenario/orchestrator.ts';

export type FixtureAccount = {email: string; password: string; phone?: string};

/** The probe names the fixture scenarios may use (the scenario validator does not know a target's probes). */
export const FIXTURE_PROBES = ['wallet', 'profile', 'thread-messages', 'thread-last', 'product'] as const;

export function fixtureProbes(origin: string, accounts: Record<string, FixtureAccount>, opts: {timeoutMs?: number} = {}): ScenarioBackend {
  const tokens = new Map<string, string>();
  const timeout = opts.timeoutMs ?? 5000;
  const call = async (method: string, p: string, body?: unknown, token?: string, signal?: AbortSignal) => {
    const r = await fetch(origin + p, {
      method, headers: {'content-type': 'application/json', ...(token ? {authorization: `Bearer ${token}`} : {})},
      body: body === undefined ? undefined : JSON.stringify(body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    });
    const text = await r.text();
    return {status: r.status, body: text ? JSON.parse(text) : null};
  };
  const tokenFor = async (account: string, signal?: AbortSignal) => {
    const hit = tokens.get(account);
    if (hit) return hit;
    const a = accounts[account];
    if (!a) throw Error(`No synthetic fixture account ${account}`);
    const r = await call('POST', '/api/auth/sign-in', {email: a.email, password: a.password}, undefined, signal);
    if (r.status !== 200 || typeof r.body?.token !== 'string') throw Error(`Probe sign-in for ${account} answered ${r.status}`);
    tokens.set(account, r.body.token);
    return r.body.token as string;
  };
  const get = async (account: string, p: string, signal?: AbortSignal) => {
    let r = await call('GET', p, undefined, await tokenFor(account, signal), signal);
    if (r.status === 401) { // session expired or reset: sign in once more
      tokens.delete(account);
      r = await call('GET', p, undefined, await tokenFor(account, signal), signal);
    }
    if (r.status !== 200) throw Error(`GET ${p} answered ${r.status}`);
    return r.body;
  };
  const id = (v: string | undefined, what: string) => {
    if (!v || !/^[A-Za-z0-9-]{1,40}$/.test(v)) throw Error(`Probe parameter ${what} is missing or malformed`);
    return encodeURIComponent(v);
  };
  return {
    async probe(name, params, account, signal) {
      switch (name) {
        case 'wallet': {
          const w = await get(account, '/api/wallet', signal);
          return {balance: w.balance, pending: w.pending};
        }
        case 'profile': {
          const u = await get(account, `/api/users/${id(params.user, 'user')}`, signal);
          return {followerCount: u.followerCount, followingCount: u.followingCount, followedByMe: u.followedByMe};
        }
        case 'thread-messages': {
          const m = await get(account, `/api/threads/${id(params.thread, 'thread')}/messages`, signal);
          return {count: Array.isArray(m.items) ? m.items.length : null};
        }
        case 'thread-last': {
          const t = (await get(account, '/api/threads', signal)).items?.find((x: any) => x.id === params.thread);
          if (!t) throw Error(`Thread ${params.thread} is not visible to ${account}`);
          return {status: t.lastMessage?.status ?? null, unread: t.unread};
        }
        case 'product': {
          const p = await get(account, `/api/products/${id(params.product, 'product')}`, signal);
          return {stock: p.stock};
        }
        default:
          throw Error(`Unknown fixture probe ${name} (known: ${FIXTURE_PROBES.join(', ')})`);
      }
    },
  };
}

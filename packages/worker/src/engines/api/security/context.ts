import {setTimeout as sleep} from 'node:timers/promises';
import type {ApiSecurity} from '../../../../../contracts/src/index.ts';
import {resolveAccounts} from '../../../shared/credentials.ts';
import {loginRequest, pick, sessionHeaders} from '../auth.ts';
import {conclusive, tryRequest, type apiSetup} from '../common.ts';

export type Setup = ReturnType<typeof apiSetup> & {job: any; security: ApiSecurity; signal?: AbortSignal};
/** What a suite hands back: its report, one line for the summary, and why there is no complete answer. */
export type SuiteResult = {report: Record<string, unknown>; summary: string; blocked?: string; evidence?: string[]};
export type Answer = Awaited<ReturnType<typeof tryRequest>>;

export const probeAt = (location: string, defectClass: string) => ({surface: 'security' as const, location: location.slice(0, 300), deviceProfile: 'any', defectClass});
export const succeeded = (status: number) => status >= 200 && status < 300;
export const refused = (status: number) => conclusive(status) && status >= 400;
/**
 * Asks again when the app says "too many requests": such an answer tells nothing about the question. It waits as long as
 * the app says (20 seconds without a hint, never more than 65), up to four times for one request and 10 minutes in all.
 */
export function patient(s: Pick<Setup, 'client' | 'signal'>) {
  let left = 10 * 60_000;
  const state = {unanswered: 0, asked: 0};
  const ask = async (...[method, path, opts]: [string, string, Parameters<typeof tryRequest>[3]?]): Promise<Answer> => {
    state.asked++;
    let r = await tryRequest(s.client, method, path, opts);
    for (let n = 0; r.status === 429 && n < 4; n++) {
      const said = Number(r.headers['retry-after'] || NaN), wait = Number.isFinite(said) ? said * 1000 : 20_000;
      if (wait > 65_000 || wait > left) break;
      left -= wait;
      await sleep(wait, undefined, {signal: s.signal});
      r = await tryRequest(s.client, method, path, opts);
    }
    if (r.status === 429 || r.status === 0) state.unanswered++;
    return r;
  };
  /** A suite that got no answer to more than one request in ten has not tested the app. */
  const gap = () => state.unanswered * 10 > state.asked ? `${state.unanswered} of ${state.asked} requests got no answer (request limit or no connection)` : undefined;
  return {ask, gap, state};
}
export const isHtml = (r: Pick<Answer, 'headers'>) => /^(text\/html|application\/xhtml\+xml)\b/i.test(r.headers['content-type'] ?? '');

/** `{{name}}` in every text of a value; an unknown name stays, so a typing mistake shows in the report. */
export function fill<T>(value: T, values: Record<string, string>): T {
  if (typeof value === 'string') return value.replace(/\{\{(\w+)\}\}/g, (whole, name) => (Object.hasOwn(values, name) ? values[name]! : whole)) as T;
  if (Array.isArray(value)) return value.map(v => fill(v, values)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, values)])) as T;
  return value;
}

export type Session = {token?: string; cookie?: string; headers?: Record<string, string>; cookies: string[]; refresh?: string};
/** A new session of this account, with everything the sign-in handed out. */
export async function openSession(s: Setup, role: string): Promise<Session> {
  const recipe = s.target.auth;
  if (!recipe || recipe.kind === 'api-key') throw Error('the API target declares no sign-in with a password');
  const {found} = await resolveAccounts(s.job, [role]);
  if (!found[role]) throw Error(`no account for ${role}`);
  const r = await loginRequest(s.client, recipe, found[role], role);
  const token = recipe.kind === 'bearer-json' ? recipe.tokenPaths.map((p: string) => pick(r.json, p)).find((v: unknown) => typeof v === 'string' && v) : undefined;
  const cookie = recipe.kind === 'form-cookie' ? r.cookies.map(c => c.split(';')[0]!).find(c => c.startsWith(recipe.cookieName + '=')) : undefined;
  const headers = recipe.kind === 'session-csrf' ? sessionHeaders(recipe, r.cookies) : undefined;
  if (r.status >= 400 || !(token || cookie || headers)) throw Error(`the sign-in of ${role} answered ${r.status}`);
  const refresh = s.security.session?.refresh && pick(r.json, s.security.session.refresh.tokenField);
  return {token, cookie, headers, cookies: r.cookies, refresh: typeof refresh === 'string' ? refresh : undefined};
}
/** Why a suite that signs in as these roles has no complete answer: a declared account without a session, or nobody signed in although some addresses need it. */
export function noSession(s: Pick<Setup, 'env'>, roles: string[], sessions: Record<string, string>, ops: {public: boolean}[]) {
  const gone = roles.filter(r => !sessions[r] && s.env.config.accounts?.[r]);
  if (gone.length) return `No session for ${gone.join(', ')}`;
  return roles.length && !roles.some(r => sessions[r]) && ops.some(o => !o.public) ? 'Nobody could sign in, so what needs a session was not tested' : undefined;
}
/** The headers that carry a session. */
export const carrying = (session: Pick<Session, 'token' | 'cookie' | 'headers'>): Record<string, string> => session.headers ? session.headers : session.token ? {authorization: 'Bearer ' + session.token} : session.cookie ? {cookie: session.cookie} : {};

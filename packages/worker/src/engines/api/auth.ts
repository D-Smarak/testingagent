import type {AuthRecipe} from '../../../../contracts/src/index.ts';
import type {TargetClient} from '../../shared/http-client.ts';

type Account = Record<string, unknown>;

/** Fill {{email}}, {{password}}, {{username}}, {{identifier}} from the account. Unknown placeholders are refused. */
export function renderTemplate(template: Record<string, string>, account: Account) {
  const value = (name: string) => {
    const v = name === 'username' ? account.username ?? account.email : name === 'identifier' ? account.identifier ?? account.email : account[name];
    if (typeof v !== 'string' || !['email', 'password', 'username', 'identifier'].includes(name)) throw Error(`Auth recipe placeholder {{${name}}} is not available`);
    return v;
  };
  return Object.fromEntries(Object.entries(template).map(([k, t]) => [k, t.replace(/\{\{(\w+)\}\}/g, (_, name) => value(name))]));
}

export const pick = (json: any, dotted: string) => dotted.split('.').reduce((v, key) => (v && typeof v === 'object' ? v[key] : undefined), json);

/** `name=value` pairs of Set-Cookie headers; the last one of a name wins, as in a browser. */
export const cookieJar = (setCookies: string[]) => new Map(setCookies.map(c => c.split(';')[0]!).filter(c => c.includes('=')).map(c => [c.slice(0, c.indexOf('=')).trim(), c.slice(c.indexOf('=') + 1)] as const));
const cookieHeader = (jar: Map<string, string>) => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
type SessionRecipe = Extract<AuthRecipe, {kind: 'session-csrf'}>;
function csrfHeaders(recipe: SessionRecipe, jar: Map<string, string>): Record<string, string> {
  let token = jar.get(recipe.csrfCookie) ?? '';
  try { token = decodeURIComponent(token); } catch { /* not encoded */ }
  return {cookie: cookieHeader(jar), [recipe.csrfHeader]: token};
}
/** The headers of a signed-in session, from everything the two answers set; undefined when no session cookie came. */
export function sessionHeaders(recipe: SessionRecipe, setCookies: string[]): Record<string, string> | undefined {
  const jar = cookieJar(setCookies);
  return jar.has(recipe.cookieName) && jar.has(recipe.csrfCookie) ? csrfHeaders(recipe, jar) : undefined;
}

/** The recipe's login request (POST is an explicit auth call, allowed by policy). Used by sign-in and by the login abuse probes. */
export async function loginRequest(client: TargetClient, recipe: AuthRecipe, account: Account, identity?: string) {
  if (recipe.kind === 'bearer-json') return client.request('POST', (identity && recipe.roleLoginPaths?.[identity]) || recipe.loginPath, {auth: true, identity, body: renderTemplate(recipe.body, account)});
  if (recipe.kind === 'form-cookie')
    return client.request('POST', recipe.loginPath, {auth: true, identity, body: new URLSearchParams(renderTemplate(recipe.fields, account)).toString(), headers: {'content-type': 'application/x-www-form-urlencoded'}});
  if (recipe.kind === 'session-csrf') {
    const page = await client.request('GET', recipe.primePath, {identity, headers: {accept: 'text/html'}});
    const first = cookieJar(page.cookies);
    if (!first.has(recipe.csrfCookie)) throw Error(`${recipe.primePath} (HTTP ${page.status}) sets no ${recipe.csrfCookie} cookie`);
    const r = await client.request('POST', (identity && recipe.roleLoginPaths?.[identity]) || recipe.loginPath, {auth: true, identity, body: renderTemplate(recipe.body, account), headers: csrfHeaders(recipe, first)});
    // A guest also has a session cookie, so only an accepted sign-in hands the cookies on.
    return {...r, cookies: r.status < 400 ? [...page.cookies, ...r.cookies] : []};
  }
  throw Error('API-key recipes have no login request');
}

export const loginPath = (recipe?: AuthRecipe) => (recipe && recipe.kind !== 'api-key' ? recipe.loginPath : undefined);

/**
 * Obtain request credentials for a synthetic account following the target's declarative recipe.
 * Returns a bearer token or, for cookie/api-key recipes, the header set to send.
 */
export async function signIn(client: TargetClient, recipe: AuthRecipe, account: Account, identity: string): Promise<{token?: string; headers?: Record<string, string>}> {
  if (recipe.kind === 'api-key') {
    const key = account[recipe.accountField];
    if (typeof key !== 'string' || !key) throw Error(`Account for ${identity} has no ${recipe.accountField}`);
    return {headers: {[recipe.header]: recipe.prefix + key}};
  }
  const r = await loginRequest(client, recipe, account, identity);
  if (recipe.kind === 'bearer-json') {
    const token = recipe.tokenPaths.map(p => pick(r.json, p)).find(v => typeof v === 'string' && v);
    if (!recipe.successStatuses.includes(r.status) || !token) throw Error(`Sign-in for ${identity} failed with HTTP ${r.status}`);
    return {token};
  }
  if (recipe.kind === 'session-csrf') {
    const headers = sessionHeaders(recipe, r.cookies);
    if (r.status >= 400 || !headers) throw Error(`Sign-in for ${identity} failed with HTTP ${r.status}`);
    return {headers};
  }
  const cookie = String(r.headers['set-cookie'] ?? '').split(/,(?=\s*[A-Za-z0-9_.-]+=)/).map(c => c.trim().split(';')[0]).find(c => c.startsWith(recipe.cookieName + '='));
  if (r.status >= 400 || !cookie) throw Error(`Sign-in for ${identity} failed with HTTP ${r.status}`);
  return {headers: {cookie}};
}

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

/** The recipe's login request (POST is an explicit auth call, allowed by policy). Used by sign-in and by the login abuse probes. */
export function loginRequest(client: TargetClient, recipe: AuthRecipe, account: Account, identity?: string) {
  if (recipe.kind === 'bearer-json') return client.request('POST', (identity && recipe.roleLoginPaths?.[identity]) || recipe.loginPath, {auth: true, identity, body: renderTemplate(recipe.body, account)});
  if (recipe.kind === 'form-cookie')
    return client.request('POST', recipe.loginPath, {auth: true, identity, body: new URLSearchParams(renderTemplate(recipe.fields, account)).toString(), headers: {'content-type': 'application/x-www-form-urlencoded'}});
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
  const cookie = String(r.headers['set-cookie'] ?? '').split(/,(?=\s*[A-Za-z0-9_.-]+=)/).map(c => c.trim().split(';')[0]).find(c => c.startsWith(recipe.cookieName + '='));
  if (r.status >= 400 || !cookie) throw Error(`Sign-in for ${identity} failed with HTTP ${r.status}`);
  return {headers: {cookie}};
}

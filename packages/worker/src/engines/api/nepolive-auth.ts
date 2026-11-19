import type {TargetClient} from '../../shared/http-client.ts';

/** Obtain an access token for a synthetic account (POST is an explicit auth call, allowed by policy). */
export async function signIn(client: TargetClient, account: Record<string, string>, identity: string) {
  const r = await client.request('POST', '/api/v1/usermanagement/auth/signin/', {auth: true, identity, body: {method: 'email', identifier: account.email, email: account.email, password: account.password}});
  const token = r.json?.tokens?.access ?? r.json?.access;
  if (r.status !== 200 || !token) throw Error(`Sign-in for ${identity} failed with HTTP ${r.status}`);
  return token as string;
}

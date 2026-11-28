import fs from 'node:fs';
import path from 'node:path';
import {config, secretDir} from '../config.ts';

const tokenFile = path.join(secretDir, 'bao-app-token');
export const baoStatus: {ttlSeconds: number | null; periodic: boolean | null; lastRenewal: string | null; lastError: string | null} = {
  ttlSeconds: null,
  periodic: null,
  lastRenewal: null,
  lastError: null,
};

function token() {
  return fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : null;
}

async function call(method: string, p: string, body?: unknown, baseUrl = config.baoUrl, value = token()) {
  if (!value) throw Error('OpenBao app token file missing');
  const r = await fetch(baseUrl + '/v1/' + p, {
    method,
    headers: {'X-Vault-Token': value, 'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw Error(`OpenBao ${p} returned HTTP ${r.status}`);
  return r.status === 204 ? {} : ((await r.json()) as any);
}

/** Unauthenticated seal check. A restarted OpenBao comes back sealed until `testingagent up` unseals it. */
export async function baoSealed(baseUrl = config.baoUrl): Promise<boolean | null> {
  try {
    const r = await fetch(baseUrl + '/v1/sys/seal-status', {signal: AbortSignal.timeout(3000)});
    if (!r.ok) return null;
    return Boolean(((await r.json()) as any).sealed);
  } catch {
    return null;
  }
}

export async function readSecret(p: string) {
  const j = await call('GET', 'secret/data/' + p);
  return j.data.data as Record<string, unknown>;
}

/** Look up the app token, renew it (periodic tokens renew indefinitely) and record the TTL. Never logs the token. */
export async function renewAppToken(baseUrl = config.baoUrl, value = token()) {
  try {
    const before = await call('GET', 'auth/token/lookup-self', undefined, baseUrl, value);
    baoStatus.periodic = Number(before.data?.period || 0) > 0;
    if (before.data?.renewable) {
      const renewed = await call('POST', 'auth/token/renew-self', {}, baseUrl, value);
      baoStatus.ttlSeconds = Number(renewed.auth?.lease_duration ?? before.data.ttl);
      baoStatus.lastRenewal = new Date().toISOString();
    } else baoStatus.ttlSeconds = Number(before.data?.ttl ?? 0);
    baoStatus.lastError = null;
  } catch (e) {
    baoStatus.lastError = String((e as Error).message).slice(0, 200);
  }
  return {...baoStatus};
}

export function startBaoRenewal(log: (message: string) => void, intervalMs = config.baoRenewIntervalMs) {
  const tick = async () => {
    const status = await renewAppToken();
    if (status.lastError) log('OpenBao token renewal failed: ' + status.lastError);
    else if (status.periodic === false && (status.ttlSeconds ?? 0) < 48 * 3600) log('OpenBao app token is not periodic and expires within 48h; run testingagent up');
  };
  const first = setTimeout(() => void tick(), 5000);
  const timer = setInterval(() => void tick(), intervalMs);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

/** Only target credentials (test accounts, overlays) may be written or read through TestingAgent APIs. */
export function assertTargetPath(p: string) {
  if (!/^testingagent\/targets\/[a-z0-9][a-z0-9/_-]{0,200}$/.test(p) || p.includes('//')) throw Object.assign(Error('Secret path must be under testingagent/targets/'), {statusCode: 400});
  return p;
}

export async function writeSecret(p: string, data: Record<string, string>) {
  await call('POST', 'secret/data/' + assertTargetPath(p), {data});
}

export async function secretExists(p: string) {
  try {
    await readSecret(assertTargetPath(p));
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove a secret. KV v2 metadata delete drops every version permanently; the current app-token policy only grants
 * secret/data/testingagent/*, so on HTTP 403 this falls back to a soft delete of the latest version (unreadable through
 * the API, but still stored until `scripts/init-secrets.py` grants secret/metadata/testingagent/* and the policy is re-applied).
 * Missing secrets are treated as already gone.
 */
export async function deleteSecret(p: string) {
  const path = assertTargetPath(p);
  try {
    await call('DELETE', 'secret/metadata/' + path);
  } catch (e) {
    const message = String((e as Error).message);
    if (/HTTP 404/.test(message)) return;
    if (!/HTTP 403/.test(message)) throw e;
    try {
      await call('DELETE', 'secret/data/' + path);
    } catch (e2) {
      if (!/HTTP 404/.test(String((e2 as Error).message))) throw e2;
    }
  }
}

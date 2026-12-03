import crypto from 'node:crypto';
import type pg from 'pg';
import {digest} from '../config.ts';

/**
 * C1 `developer` role. Deny by default: a developer token reaches ONLY the routes below (exact method + registered
 * Fastify route pattern). Every other route — including any route added later — answers 403 in the auth hook, before
 * its handler runs. OD-10 is unanswered, so the safe default applies: read results, open bugs and coverage, and start
 * observe-class checks only (jobs are re-decided with `decideObserveOnly`, at creation and at lease).
 * Never on this list: projects, environments, policy, schedules, grants, secrets, models, settings, workers, pairing,
 * sessions, artifacts download, event streams, `/api/v1/worker/*` and `/model/v1/*`.
 */
export const DEVELOPER_ROUTES: readonly string[] = [
  'GET /api/v1/projects/:name/open-bugs',
  'GET /api/v1/projects/:name/coverage',
  'GET /api/v1/jobs/:id',
  'GET /api/v1/incidents/:id',
  'POST /api/v1/jobs',
  'POST /api/v1/projects/:name/verify-change',
  'POST /api/v1/incidents/:id/reproduce',
];
const ALLOWED = new Set(DEVELOPER_ROUTES);

export const developerRouteAllowed = (method: string, routeUrl: string | undefined) => Boolean(routeUrl) && ALLOWED.has(`${method.toUpperCase()} ${routeUrl}`);

export type DeveloperIdentity = {role: 'developer'; tokenId: string; name: string};

/** A live (not revoked, not expired) developer token, or undefined. Only the sha256 is ever stored or compared. */
export async function developerIdentity(db: pg.Pool | pg.PoolClient, token: string): Promise<DeveloperIdentity | undefined> {
  const row = (await db.query('SELECT id, name FROM developer_tokens WHERE token_hash=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())', [digest(token)])).rows[0];
  return row ? {role: 'developer', tokenId: row.id, name: row.name} : undefined;
}

export const isDeveloper = (req: any): boolean => req.identity?.role === 'developer';

/** Admin or developer; the developer route allowlist itself is enforced in the auth hook. */
export function adminOrDeveloper(req: any) {
  const role = req.identity?.role;
  if (role !== 'admin' && role !== 'developer') throw Object.assign(Error('Administrator or developer token required'), {statusCode: 403});
}

/** The audit/job actor string for the caller. Admin callers keep their historical actor names. */
export const actorOf = (req: any, adminActor: string) => (isDeveloper(req) ? `developer:${req.identity.name}` : adminActor);
export const developerActor = (req: any) => (isDeveloper(req) ? {tokenId: req.identity.tokenId as string, name: req.identity.name as string} : undefined);

/**
 * Keys a developer response never carries, at any depth: job fences, tokens, secret values, raw credentials, and the
 * C3 lease-only model settings (`modelAccess` with the Class 1 subscription list, `modelRoles`). The job's data class
 * (`data_class`, `policy_snapshot.dataClass`) stays visible: it is a label the developer needs, not a secret.
 */
const STRIPPED = /^(fence|token|token_hash|tokenHash|adminToken|secret|secrets|value|password|apiKey|api_key|bao_path|baoPath|credentials|modelAccess|modelRoles|class1Subscription)$/i;

/** Deep copy without the stripped keys. Used on every allowlisted developer read. */
export function developerView<T>(value: T): T {
  const walk = (v: any): any => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.entries(v).filter(([k]) => !STRIPPED.test(k)).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value);
}

export const newDeveloperToken = () => 'tad_' + crypto.randomBytes(32).toString('hex');

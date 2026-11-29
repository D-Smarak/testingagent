import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {digest} from '../config.ts';
import {admin} from '../auth/guards.ts';
import {newDeveloperToken} from '../auth/developer.ts';
import {audit} from '../services/audit.ts';
import type {Deps} from './types.ts';

const createSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$/, 'name: 1-60 characters, letters, digits, . _ -'),
  expiresInDays: z.number().int().min(1).max(3650).optional(),
}).strict();

/**
 * C1 developer-token administration (admin only). The token is returned exactly once by the create call and stored
 * only as its sha256; the list never contains the token or its hash. Revocation is immediate (the auth hook re-reads
 * the row on every request).
 */
export async function developerRoutes(app: FastifyInstance, {db}: Deps) {
  app.post('/api/v1/developer-tokens', async (req: any) => {
    admin(req);
    const b = createSchema.parse(req.body ?? {});
    const id = crypto.randomUUID(), token = newDeveloperToken();
    const row = (await db.query(
      `INSERT INTO developer_tokens(id,name,token_hash,created_by,expires_at)
       VALUES($1,$2,$3,'admin',CASE WHEN $4::int IS NULL THEN NULL ELSE now() + make_interval(days => $4::int) END)
       RETURNING id,name,created_at,expires_at`, [id, b.name, digest(token), b.expiresInDays ?? null])).rows[0];
    await audit(db, 'admin', 'developer-token.created', id, {name: b.name, expiresInDays: b.expiresInDays ?? null});
    return {...row, token, note: 'Shown once. Store it in a mode-0600 file for `testingagent mcp --server <url> --token-file <path>`.'};
  });

  app.get('/api/v1/developer-tokens', async (req: any) => {
    admin(req);
    return (await db.query(
      `SELECT id,name,created_by,created_at,expires_at,revoked_at,
         CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at IS NOT NULL AND expires_at <= now() THEN 'expired' ELSE 'active' END AS status
       FROM developer_tokens ORDER BY created_at DESC`)).rows;
  });

  app.post('/api/v1/developer-tokens/:id/revoke', async (req: any, reply) => {
    admin(req);
    const id = z.string().uuid().parse(req.params.id);
    const r = await db.query('UPDATE developer_tokens SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL RETURNING id,name,revoked_at', [id]);
    if (!r.rowCount) return reply.code(404).send({error: 'Unknown or already revoked developer token'});
    await audit(db, 'admin', 'developer-token.revoked', id, {name: r.rows[0].name});
    return r.rows[0];
  });
}

import type pg from 'pg';
import {redact} from '../config.ts';

type Querier = pg.Pool | pg.PoolClient;

/** Append an audit event. Data is redacted; callers must never pass secret values. */
export async function audit(q: Querier, actor: string, action: string, subject: string | null, data: Record<string, unknown> = {}) {
  await q.query('INSERT INTO audit_events(actor,action,subject,data) VALUES($1,$2,$3,$4)', [actor, action, subject, JSON.parse(redact(JSON.stringify(data)))]);
}

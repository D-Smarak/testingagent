import type pg from 'pg';
import {MAX_SESSION_SECRETS_PER_JOB, isSecretCapableJob, sessionSecretIdsSchema, type SessionSecretRef} from '../../../../packages/contracts/src/index.ts';
import {deleteSecret} from '../secrets/bao.ts';
import {audit} from './audit.ts';

type Q = pg.Pool | pg.PoolClient;
const TERMINAL = ['passed', 'failed', 'blocked', 'cancelled'];

/** OpenBao path for a secret value; project names are slugged so the path always passes assertTargetPath. */
export function sessionSecretPath(projectName: string, id: string) {
  const slug = projectName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+/, '').slice(0, 80) || 'project';
  return `testingagent/targets/${slug}/session-secrets/${id}`;
}

/** Validate `input.secrets` ids, and return the input with names-only `sessionSecrets`. Binding happens after the job row exists. */
export async function resolveSecretInput(db: Q, project: {id: string}, engine: string, input: any) {
  if (input?.secrets === undefined) return {input, refs: [] as SessionSecretRef[], bind: [] as string[]};
  if (!isSecretCapableJob(engine, input)) throw Object.assign(Error('Secrets can only be attached to web exploration and Android exploration sessions'), {statusCode: 400});
  const parsed = sessionSecretIdsSchema.safeParse(input.secrets);
  if (!parsed.success) throw Object.assign(Error(`secrets must be a list of at most ${MAX_SESSION_SECRETS_PER_JOB} secret ids`), {statusCode: 400});
  const ids = [...new Set(parsed.data)];
  const {secrets: _drop, ...rest} = input;
  if (!ids.length) return {input: rest, refs: [], bind: []};
  const rows = (await db.query(
    `SELECT id, name, kind, scope, job_id, expires_at FROM session_secrets WHERE project_id=$1 AND id = ANY($2) AND deleted_at IS NULL`, [project.id, ids])).rows;
  if (rows.length !== ids.length) throw Object.assign(Error('Unknown, deleted or foreign secret id'), {statusCode: 400});
  for (const r of rows) {
    if (r.expires_at && new Date(r.expires_at).getTime() < Date.now()) throw Object.assign(Error(`Secret "${r.name}" has expired`), {statusCode: 400});
    if (r.scope === 'session' && r.job_id) throw Object.assign(Error(`Secret "${r.name}" is already bound to another session`), {statusCode: 400});
  }
  if (new Set(rows.map(r => r.name.toLowerCase())).size !== rows.length) throw Object.assign(Error('Attached secrets must have distinct names'), {statusCode: 400});
  const refs: SessionSecretRef[] = rows.map(r => ({id: r.id, name: r.name, kind: r.kind}));
  return {input: {...rest, sessionSecrets: refs}, refs, bind: rows.filter(r => r.scope === 'session').map(r => r.id as string)};
}

/** Bind session-scope secrets to the created job. False when another job won the race. */
export async function bindSecrets(db: Q, jobId: string, ids: string[]) {
  if (!ids.length) return true;
  const r = await db.query(`UPDATE session_secrets SET job_id=$1, expires_at=NULL WHERE id = ANY($2) AND job_id IS NULL AND deleted_at IS NULL RETURNING id`, [jobId, ids]);
  return r.rowCount === ids.length;
}

async function purge(db: Q, rows: {id: string; bao_path: string; project_id: string}[], reason: string) {
  let n = 0;
  for (const r of rows) {
    try {
      await deleteSecret(r.bao_path);
      await db.query('UPDATE session_secrets SET deleted_at=now() WHERE id=$1 AND deleted_at IS NULL', [r.id]);
      await audit(db, 'system', 'session-secret.deleted', r.id, {reason});
      n++;
    } catch {
      // OpenBao unavailable: the row stays live and the sweeper retries; nothing is marked deleted without the value being gone.
    }
  }
  return n;
}

/** A job reached a terminal state: its session-scope secrets are deleted from OpenBao. */
export async function cleanupJobSecrets(db: Q, jobId: string) {
  const rows = (await db.query(`SELECT id, bao_path, project_id FROM session_secrets WHERE job_id=$1 AND scope='session' AND deleted_at IS NULL`, [jobId])).rows;
  return purge(db, rows, 'job-finished');
}

/** Periodic safety net: expired-and-unbound, orphaned, or bound to a terminal job (covers cancels and crashes). */
export async function sweepSessionSecrets(db: Q) {
  const rows = (await db.query(
    `SELECT s.id, s.bao_path, s.project_id FROM session_secrets s LEFT JOIN jobs j ON j.id=s.job_id
     WHERE s.scope='session' AND s.deleted_at IS NULL AND (
       (s.job_id IS NULL AND (s.expires_at IS NULL OR s.expires_at < now())) OR j.status = ANY($1))
     LIMIT 100`, [TERMINAL])).rows;
  return purge(db, rows, 'sweep');
}

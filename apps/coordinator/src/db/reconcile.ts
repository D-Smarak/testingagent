import type pg from 'pg';
import {db} from './pool.ts';
import {selfReportJob} from '../services/own-issues.ts';

/** Requeue (or interrupt) jobs whose lease expired, release their resources and revoke model tokens. */
export async function reconcile(pool: pg.Pool = db) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const expired = await client.query("SELECT id FROM jobs WHERE status='running' AND lease_until<now() FOR UPDATE");
    for (const {id} of expired.rows) {
      const updated = await client.query(
        "UPDATE jobs SET status=CASE WHEN attempts<max_attempts THEN 'queued' ELSE 'interrupted' END,worker_id=NULL,fence=NULL,lease_until=NULL,updated_at=now() WHERE id=$1 RETURNING id,project_id,engine,status",
        [id],
      );
      // D-42: a job that ends with no result because its worker was lost is an issue of TestingAgent itself.
      const ended = updated.rows[0];
      if (ended?.status === 'interrupted') await selfReportJob(client, ended, 'interrupted', null);
      await client.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'lease_expired','{}')", [id]);
      await client.query('DELETE FROM resource_leases WHERE job_id=$1', [id]);
      await client.query('UPDATE model_tokens SET revoked=true WHERE job_id=$1', [id]);
    }
    // A job blocked only because evidence was pending, and later finalized as passed, resolves its own incident.
    await client.query(
      "UPDATE incidents i SET status='resolved',resolution=j.result,updated_at=now() FROM jobs j WHERE i.job_id=j.id AND i.status='blocked' AND j.status='passed' AND i.details->'details'->>'evidencePending'='true'",
    );
    await client.query('COMMIT');
    return expired.rowCount;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

import type pg from 'pg';

export function admin(req: any) {
  if (req.identity?.role !== 'admin') throw Object.assign(Error('Administrator required'), {statusCode: 403});
}

/** Admins may act on any job; a worker only on the job it currently holds with the matching fence. */
export async function ownsJob(db: pg.Pool | pg.PoolClient, req: any, id: string, fence = req.headers['x-job-fence']) {
  const job = (await db.query('SELECT * FROM jobs WHERE id=$1', [id])).rows[0];
  if (!job) throw Error('Unknown job');
  if (req.identity?.role === 'admin') return job;
  if (job.worker_id !== req.identity.workerId || job.fence !== fence) throw Object.assign(Error('Job ownership/fence denied'), {statusCode: 403});
  return job;
}

export async function transaction<T>(db: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const value = await fn(c);
    await c.query('COMMIT');
    return value;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

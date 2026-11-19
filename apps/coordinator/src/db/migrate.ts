import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type pg from 'pg';
import {root} from '../config.ts';

/** Read root-relative so both tsx (host) and the bundled coordinator image find the files. */
export const migrationsDir = path.join(root, 'apps/coordinator/src/db/migrations');
const LOCK_ID = 79183643;

export type Migration = {version: number; name: string; sql: string; checksum: string};

export function loadMigrations(dir = migrationsDir): Migration[] {
  const files = fs.readdirSync(dir).filter(f => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const migrations = files.map(file => {
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    return {version: Number(file.slice(0, 4)), name: file.slice(5, -4), sql, checksum: crypto.createHash('sha256').update(sql).digest('hex')};
  });
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw Error(`Migration numbering gap or duplicate at ${m.version}_${m.name}`);
  });
  return migrations;
}

/**
 * Apply pending migrations in order, each in its own transaction, under an advisory lock.
 * Refuses to continue if an already-applied migration file was edited (checksum drift).
 */
export async function migrate(pool: pg.Pool, migrations = loadMigrations()) {
  const client = await pool.connect();
  const applied: number[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations(version int PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Map<number, string>((await client.query('SELECT version, checksum FROM schema_migrations')).rows.map(r => [r.version, r.checksum]));
    for (const [version, checksum] of done) {
      const file = migrations.find(m => m.version === version);
      if (!file) throw Error(`Database has migration ${version} that this build does not know; refusing to start`);
      if (file.checksum !== checksum) throw Error(`Applied migration ${version}_${file.name} was modified (checksum drift); refusing to start`);
    }
    for (const m of migrations) {
      if (done.has(m.version)) continue;
      try {
        await client.query('BEGIN');
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations(version,name,checksum) VALUES($1,$2,$3)', [m.version, m.name, m.checksum]);
        await client.query('COMMIT');
        applied.push(m.version);
      } catch (e) {
        await client.query('ROLLBACK');
        throw Object.assign(Error(`Migration ${m.version}_${m.name} failed: ${(e as Error).message}`), {cause: e});
      }
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    client.release();
  }
}

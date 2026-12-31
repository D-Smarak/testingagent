import type pg from 'pg';
import {db} from './pool.ts';

export async function setting(key: string, pool: pg.Pool | pg.PoolClient = db) {
  return (await pool.query('SELECT value FROM settings WHERE key=$1', [key])).rows[0]?.value;
}

/** Hosts no project on this install may ever target, whatever its manifest says (add-only through the API). */
export async function protectedHosts(pool: pg.Pool | pg.PoolClient = db): Promise<string[]> {
  const hosts = (await setting('protectedHosts', pool))?.hosts;
  return Array.isArray(hosts) ? hosts : [];
}

export async function executionSettings(pool: pg.Pool | pg.PoolClient = db): Promise<{productionEnabled: boolean}> {
  const value = await setting('execution', pool);
  return {productionEnabled: value?.productionEnabled === true};
}

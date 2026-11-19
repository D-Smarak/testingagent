import pg from 'pg';
import {config} from '../config.ts';

export function createPool(connectionString: string, max = 8) {
  return new pg.Pool({connectionString, max, connectionTimeoutMillis: 5000});
}

export const db = createPool(config.databaseUrl);
export type Db = pg.Pool;

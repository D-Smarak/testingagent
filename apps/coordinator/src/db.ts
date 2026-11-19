// Compatibility shim: Phase 1 scripts import {db, migrate, reconcile, setting} from here.
import {db} from './db/pool.ts';
import {migrate as runMigrations} from './db/migrate.ts';
export {db} from './db/pool.ts';
export {reconcile} from './db/reconcile.ts';
export {setting} from './db/settings.ts';
export async function migrate() {
  return runMigrations(db);
}

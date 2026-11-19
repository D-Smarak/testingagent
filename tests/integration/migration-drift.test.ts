import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {migrate} from '../../apps/coordinator/src/db/migrate.ts';
import {setup} from './harness.ts';

let h: Awaited<ReturnType<typeof setup>>;
before(async () => (h = await setup()));
after(() => h.teardown());

test('re-running migrations is a no-op', async () => {
  assert.deepEqual(await migrate(h.db), []);
});

test('an edited applied migration (checksum drift) refuses startup', async () => {
  await h.db.query("UPDATE schema_migrations SET checksum='tampered' WHERE version=2");
  await assert.rejects(() => migrate(h.db), /checksum drift/);
  await h.db.query('DELETE FROM schema_migrations WHERE version=2');
});

test('a database from a newer build is refused', async () => {
  await h.db.query("INSERT INTO schema_migrations(version,name,checksum) VALUES(99,'future','x') ON CONFLICT DO NOTHING");
  await assert.rejects(() => migrate(h.db), /does not know/);
});

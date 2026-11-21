// Rehearse migrations on a disposable copy of the live database and prove Phase 1 rows are untouched.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {runtime, state} from '../../apps/coordinator/src/config.ts';
import {createPool} from '../../apps/coordinator/src/db/pool.ts';
import {migrate} from '../../apps/coordinator/src/db/migrate.ts';

// Usage: tsx scripts/phase-a/migration-rehearsal.ts <report.json under .state/reports>. Evidence files are never overwritten.
const target = process.argv[2];
if (!target) throw Error('Pass the report path, e.g. .state/reports/phase-a/A4/migration-rehearsal-0005.json');
const outFile = path.resolve(target);
if (!outFile.startsWith(path.join(state, 'reports') + path.sep)) throw Error('The report must live under .state/reports');
if (fs.existsSync(outFile)) throw Error('Refusing to overwrite existing evidence: ' + outFile);
const copy = 'testingagent_migration_rehearsal';
const pg = (args: string[], input?: Buffer) => {
  const r = spawnSync('podman', ['exec', '-i', 'testingagent-postgres-1', ...args], {input, maxBuffer: 1024 ** 3});
  if (r.status !== 0) throw Error(args.join(' ') + ': ' + r.stderr.toString().slice(0, 500));
  return r.stdout;
};
const tables = ['projects', 'workers', 'devices', 'jobs', 'job_events', 'resource_leases', 'artifacts', 'incidents', 'repair_attempts', 'lessons', 'settings', 'model_tokens', 'model_usage', 'integration_runs', 'pairing_codes'];
const url = `postgresql://testingagent:${runtime.databasePassword}@127.0.0.1:15432/${copy}`;
pg(['dropdb', '-U', 'testingagent', '--if-exists', copy]);
pg(['createdb', '-U', 'testingagent', copy]);
const dump = pg(['pg_dump', '-U', 'testingagent', 'testingagent']);
pg(['psql', '-U', 'testingagent', '-d', copy, '-v', 'ON_ERROR_STOP=1', '-q'], dump);
const pool = createPool(url, 2);
const report: any = {time: new Date().toISOString(), database: copy};
try {
  const counts = async () => Object.fromEntries(await Promise.all(tables.map(async t => [t, Number((await pool.query(`SELECT count(*) FROM ${t}`)).rows[0].count)])));
  const snapshot = async () => (await pool.query("SELECT md5(string_agg(id::text||status||coalesce(result::text,''),',' ORDER BY id)) AS h FROM jobs")).rows[0].h;
  report.before = await counts();
  const jobsHash = await snapshot();
  const settingsBefore = Object.fromEntries((await pool.query('SELECT key,value FROM settings')).rows.map(r => [r.key, r.value]));
  report.appliedFirst = await migrate(pool);
  report.appliedSecond = await migrate(pool);
  report.after = await counts();
  // Migrations are additive: no row of any other table appears or disappears; settings may only gain keys, and every
  // pre-existing setting must survive as a subset of its new value (e.g. budget gaining cap fields, never losing one).
  const {settings: sb, ...restBefore} = report.before, {settings: sa, ...restAfter} = report.after;
  assert.deepEqual(restAfter, restBefore, 'Phase 1 row counts changed');
  assert.ok(sa >= sb, 'settings rows were removed');
  const subset = (a: any, b: any): boolean => (a && typeof a === 'object' && !Array.isArray(a) ? b && typeof b === 'object' && Object.keys(a).every(k => subset(a[k], b[k])) : JSON.stringify(a) === JSON.stringify(b));
  const settingsAfter = Object.fromEntries((await pool.query('SELECT key,value FROM settings')).rows.map(r => [r.key, r.value]));
  for (const [key, value] of Object.entries(settingsBefore)) assert.ok(subset(value, settingsAfter[key]), `setting ${key} lost or changed an existing value`);
  report.settingsAdded = Object.keys(settingsAfter).filter(k => !(k in settingsBefore));
  assert.deepEqual((await pool.query("SELECT value FROM settings WHERE key='execution'")).rows[0].value, {productionEnabled: false});
  assert.equal(await snapshot(), jobsHash, 'Phase 1 job rows changed');
  assert.deepEqual(report.appliedSecond, [], 'Re-running migrations must be a no-op');
  report.historicalJob = (await pool.query("SELECT count(*) FROM artifacts WHERE job_id='e88f48c7-426d-42d7-bc7d-85f7f5dd66c7' AND status='available'")).rows[0].count;
  report.preservedArtifacts = (await pool.query("SELECT count(*) FROM artifacts WHERE retention_class='phase1-preserved'")).rows[0].count;
  report.pilotGrants = (await pool.query('SELECT device_id,package_name FROM device_package_grants')).rows.length;
  report.legacyIncidents = (await pool.query('SELECT count(*) FROM incidents WHERE fingerprint_version=1')).rows[0].count;
  report.status = 'pass';
} catch (e) {
  report.status = 'fail';
  report.error = String(e);
  process.exitCode = 1;
} finally {
  await pool.end();
  pg(['dropdb', '-U', 'testingagent', '--if-exists', copy]);
}
fs.mkdirSync(path.dirname(outFile), {recursive: true});
fs.writeFileSync(outFile, JSON.stringify(report, null, 2), {flag: 'wx'});
console.log(JSON.stringify(report, null, 2));

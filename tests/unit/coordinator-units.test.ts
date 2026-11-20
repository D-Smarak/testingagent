import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseAllowedOrigins, DEFAULT_ALLOWED_ORIGINS} from '../../apps/coordinator/src/config.ts';
import {loadMigrations} from '../../apps/coordinator/src/db/migrate.ts';
import {conclusivePassKeys, fingerprintFor, probeKeyFor} from '../../apps/coordinator/src/services/incidents.ts';

test('ALLOWED_ORIGINS defaults to the Phase 1 loopback origins and accepts only bare origins', () => {
  assert.deepEqual(parseAllowedOrigins(undefined), DEFAULT_ALLOWED_ORIGINS);
  assert.deepEqual(parseAllowedOrigins('https://ta.example.ts.net, http://127.0.0.1:18401'), ['https://ta.example.ts.net', 'http://127.0.0.1:18401']);
  assert.throws(() => parseAllowedOrigins('https://ta.example.ts.net/path'), /bare origins/);
});

test('migrations load in contiguous order with stable checksums', () => {
  const m = loadMigrations();
  assert.deepEqual(m.map(x => x.version).slice(0, 2), [1, 2]);
  assert.equal(m[0].checksum, loadMigrations()[0].checksum);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-mig-'));
  fs.writeFileSync(path.join(dir, '0001_a.sql'), 'SELECT 1;');
  fs.writeFileSync(path.join(dir, '0003_c.sql'), 'SELECT 1;');
  assert.throws(() => loadMigrations(dir), /gap/);
  fs.rmSync(dir, {recursive: true, force: true});
});

test('probe keys separate environment, location, device profile and defect class; fingerprints add the signature', () => {
  const probe = {surface: 'web' as const, location: '/users', deviceProfile: 'web-mobile', defectClass: 'http-5xx'};
  const base = probeKeyFor('p', 'e1', probe);
  assert.notEqual(base, probeKeyFor('p', 'e2', probe));
  assert.notEqual(base, probeKeyFor('p', 'e1', {...probe, location: '/settings'}));
  assert.notEqual(base, probeKeyFor('p', 'e1', {...probe, deviceProfile: 'web-desktop'}));
  assert.notEqual(base, probeKeyFor('p', 'e1', {...probe, defectClass: 'console-error'}));
  assert.equal(fingerprintFor(base, probe, 'GET /api/v1/users/12 500'), fingerprintFor(base, probe, 'GET /api/v1/users/99 500'));
  assert.notEqual(fingerprintFor(base, probe, 'GET /api/v1/users 500'), fingerprintFor(base, probe, 'GET /api/v1/users 502'));
});

test('conclusivePassKeys: pass resolves only when no failed/blocked assertion shares its probe', () => {
  const job = {id: 'j', project_id: 'p', environment_id: 'e'};
  const pr = (location: string) => ({surface: 'web' as const, location, deviceProfile: 'any', defectClass: 'http-5xx'});
  const keys = conclusivePassKeys(job, [
    {probe: pr('/a'), status: 'failed'}, {probe: pr('/a'), status: 'passed'},
    {probe: pr('/b'), status: 'passed'}, {probe: pr('/b'), status: 'skipped'},
    {probe: pr('/c'), status: 'passed'}, {probe: pr('/c'), status: 'blocked'},
    {probe: pr('/d'), status: 'skipped'},
  ]);
  assert.deepEqual([...keys], [probeKeyFor('p', 'e', pr('/b'))]);
});

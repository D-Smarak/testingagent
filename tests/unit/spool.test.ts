import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {pendingManifests} from '../../packages/worker/src/spool.ts';

test('only worker-owned job and attempt directories are searched for pending uploads', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-spool-'));
  const job = path.join(root, 'd926af1f-b840-40ed-8796-2546dc574821');
  const attempt = path.join(job, '4e6bd3c7-6f30-4ae5-a692-e7f757a8874a');
  const checkout = path.join(attempt, 'checkout-worktree', 'repo');
  try {
    fs.mkdirSync(checkout, {recursive: true});
    fs.writeFileSync(path.join(checkout, 'pending.json'), '{}');
    fs.writeFileSync(path.join(job, 'pending.json'), '{}');
    fs.writeFileSync(path.join(attempt, 'pending.json'), '{}');
    const other = path.join(job, '9bfefd5f-2a10-4abe-87ab-01a540968f11');
    fs.mkdirSync(other);
    fs.symlinkSync(path.join(checkout, 'pending.json'), path.join(other, 'pending.json'));
    assert.deepEqual(pendingManifests(root).sort(), [
      path.join(attempt, 'pending.json'), path.join(job, 'pending.json'),
    ].sort());
  } finally {
    fs.rmSync(root, {recursive: true});
  }
});

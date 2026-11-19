import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {Readable} from 'node:stream';
import {HeadObjectCommand, GetObjectCommand, ListObjectsV2Command} from '@aws-sdk/client-s3';
import {setup} from './harness.ts';

let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let base: string, jobId: string, fence: string;
const CHUNK = crypto.createHash('sha512').update('ta').digest().subarray(0, 64);

function* chunks(size: number) {
  const block = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < block.length; i += CHUNK.length) CHUNK.copy(block, i);
  for (let sent = 0; sent < size; sent += block.length) yield block.subarray(0, Math.min(block.length, size - sent));
}
const sha = (size: number) => {
  const h = crypto.createHash('sha256');
  for (const c of chunks(size)) h.update(c);
  return h.digest('hex');
};

before(async () => {
  h = await setup({artifactMaxBytes: 256 * 1024 ** 2});
  w = await h.worker(['web']);
  const p = await h.admin('POST', '/api/v1/projects', {name: 'it-artifacts', baseUrl: 'http://127.0.0.1:9'});
  jobId = (await h.admin('POST', '/api/v1/jobs', {projectId: p.body.id, engine: 'web'})).body.id;
  fence = (await w.call('POST', '/api/v1/worker/lease', {})).body.job.fence;
  base = await h.app.listen({port: 0, host: '127.0.0.1'});
});
after(() => h.teardown());

async function upload(name: string, size: number, declared: number, sha256: string) {
  const r = await fetch(`${base}/api/v1/jobs/${jobId}/artifacts`, {
    method: 'POST',
    headers: {authorization: 'Bearer ' + w.token, 'x-job-fence': fence, 'content-type': 'application/octet-stream', 'content-length': String(declared), 'x-artifact-size': String(declared), 'x-artifact-name': name, 'x-artifact-mime': 'application/octet-stream', 'x-artifact-sha256': sha256},
    body: Readable.toWeb(Readable.from(chunks(size))) as any,
    duplex: 'half',
  } as RequestInit).catch(e => ({status: 0, json: async () => ({error: String(e)})}) as any);
  return {status: r.status, body: await r.json().catch(() => ({}))};
}

test('a 160 MiB artifact (old limit 40 MiB) streams to storage; memory does not scale with size', async () => {
  assert.equal((await upload('warmup.bin', 16 * 1024 ** 2, 16 * 1024 ** 2, sha(16 * 1024 ** 2))).status, 200);
  const size = 160 * 1024 ** 2, digest = sha(size);
  const rssBefore = process.memoryUsage().rss;
  let peak = rssBefore;
  const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 25);
  const r = await upload('large.bin', size, size, digest);
  clearInterval(sampler);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'available');
  const obj = await h.s3.send(new GetObjectCommand({Bucket: h.bucket, Key: r.body.object_key}));
  const stored = crypto.createHash('sha256');
  for await (const c of obj.Body as any) stored.update(c);
  assert.equal(stored.digest('hex'), digest);
  const growthMiB = (peak - rssBefore) / 1024 ** 2;
  console.log(`rss growth during 160 MiB upload after warm-up: ${growthMiB.toFixed(1)} MiB (client + server + SDK in one process)`);
  // Buffering the body would need >= 160 MiB; streaming stays far below the artifact size.
  assert.ok(growthMiB < 80, `RSS grew ${growthMiB} MiB`);
});

test('checksum mismatch is rejected and leaves no final or temporary object', async () => {
  const r = await upload('bad.bin', 2 * 1024 ** 2, 2 * 1024 ** 2, 'f'.repeat(64));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /checksum/);
  await assert.rejects(() => h.s3.send(new HeadObjectCommand({Bucket: h.bucket, Key: `jobs/${jobId}/${'f'.repeat(64)}/bad.bin`})));
  assert.equal((await h.s3.send(new ListObjectsV2Command({Bucket: h.bucket, Prefix: 'incoming/'}))).KeyCount ?? 0, 0);
  const row = (await h.db.query("SELECT status FROM artifacts WHERE name='bad.bin'")).rows[0];
  assert.equal(row.status, 'pending');
});

test('declared size above the configured maximum is refused up front', async () => {
  const r = await upload('huge.bin', 1024, 300 * 1024 ** 2, 'a'.repeat(64));
  assert.ok([413, 0].includes(r.status), String(r.status));
});

test('a stale fence cannot upload evidence', async () => {
  const r = await fetch(`${base}/api/v1/jobs/${jobId}/artifacts`, {method: 'POST', headers: {authorization: 'Bearer ' + w.token, 'x-job-fence': crypto.randomUUID(), 'content-type': 'application/octet-stream', 'x-artifact-size': '3', 'x-artifact-name': 'x.txt', 'x-artifact-mime': 'text/plain', 'x-artifact-sha256': crypto.createHash('sha256').update('abc').digest('hex')}, body: 'abc'});
  assert.equal(r.status, 403);
});

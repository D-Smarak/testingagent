import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {putStreamHashed} from '../../apps/coordinator/src/storage.ts';
import {inspectBuildChunk} from '../../apps/coordinator/src/routes/builds.ts';

/** Regression: a guard that rejects the first chunk while CreateMultipartUpload is still pending crashed the coordinator. */
test('putStreamHashed rejects (never crashes) when the chunk guard fails before S3 iteration starts', async () => {
  let uncaught: unknown;
  const onUncaught = (e: unknown) => { uncaught = e; };
  process.on('uncaughtException', onUncaught);
  const sent: string[] = [];
  const client: any = {send: async (cmd: any) => {
    sent.push(cmd.constructor.name);
    await new Promise(r => setTimeout(r, 50));
    return {UploadId: 'u1', ETag: 'e'};
  }};
  const head = {buf: Buffer.alloc(0)};
  try {
    await assert.rejects(
      putStreamHashed({key: 'k', body: Readable.from([Buffer.from('hello not a zip')]), mime: 'x', bucket: 'b', client, inspect: (c, seen) => inspectBuildChunk(c, seen, head)}),
      (e: any) => e.statusCode === 400 && /not an APK/.test(e.message));
    await new Promise(r => setTimeout(r, 100));
    assert.equal(uncaught, undefined);
    assert.ok(sent.includes('AbortMultipartUploadCommand'), 'the partial multipart upload is aborted');
  } finally {
    process.off('uncaughtException', onUncaught);
  }
});

import {Transform, type Readable} from 'node:stream';
import crypto from 'node:crypto';
import {S3Client, CreateBucketCommand, HeadBucketCommand, PutObjectCommand, GetObjectCommand, CopyObjectCommand, DeleteObjectCommand,
  CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand} from '@aws-sdk/client-s3';
import {config, runtime, digest} from './config.ts';

// Checksums are verified by us (sha256 over the stream); SDK trailer checksums would force
// aws-chunked encoding that the local SeaweedFS S3 gateway does not need.
export function createS3(endpoint = config.s3Endpoint) {
  return new S3Client({
    endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: {accessKeyId: runtime.s3AccessKey, secretAccessKey: runtime.s3SecretKey},
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}
export const s3 = createS3();

export async function ensureBucket(bucket = config.bucket, client = s3) {
  try {
    await client.send(new HeadBucketCommand({Bucket: bucket}));
  } catch {
    await client.send(new CreateBucketCommand({Bucket: bucket}));
  }
}

/** Buffered put (kept for Phase 1 scripts). */
export async function putEvidence(key: string, data: Buffer, mime: string, sha256: string) {
  if (digest(data) !== sha256) throw Error('Artifact checksum mismatch');
  await s3.send(new PutObjectCommand({Bucket: config.bucket, Key: key, Body: data, ContentType: mime, Metadata: {sha256}}));
}

export async function getEvidence(key: string) {
  return s3.send(new GetObjectCommand({Bucket: config.bucket, Key: key}));
}

export class ArtifactStreamError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

/**
 * Stream an upload into S3 without buffering it: write to a temporary key while hashing,
 * verify size and sha256, then copy to the final key. A mismatch leaves no final object.
 */
export async function putEvidenceStream(opts: {key: string; body: Readable; size: number; mime: string; sha256: string; bucket?: string; client?: S3Client}) {
  const bucket = opts.bucket || config.bucket, client = opts.client || s3;
  const hash = crypto.createHash('sha256');
  let seen = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      seen += chunk.length;
      if (seen > opts.size) return done(new ArtifactStreamError('Artifact larger than declared size', 413));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  const incoming = `incoming/${crypto.randomUUID()}`;
  opts.body.on('error', e => meter.destroy(e));
  opts.body.pipe(meter);
  try {
    if (opts.size > MULTIPART_THRESHOLD) await multipartPut(client, bucket, incoming, meter, opts.mime, opts.sha256);
    else await client.send(new PutObjectCommand({Bucket: bucket, Key: incoming, Body: meter, ContentLength: opts.size, ContentType: opts.mime, Metadata: {sha256: opts.sha256}}));
    const actual = hash.digest('hex');
    if (seen !== opts.size) throw new ArtifactStreamError('Artifact size mismatch', 400);
    if (actual !== opts.sha256) throw new ArtifactStreamError('Artifact checksum mismatch', 400);
    await client.send(new CopyObjectCommand({Bucket: bucket, Key: opts.key, CopySource: `${bucket}/${incoming}`, ContentType: opts.mime, Metadata: {sha256: opts.sha256}, MetadataDirective: 'REPLACE'}));
    return {size: seen, sha256: actual};
  } finally {
    await client.send(new DeleteObjectCommand({Bucket: bucket, Key: incoming})).catch(() => {});
  }
}

/** Above this size, uploads go through S3 multipart in bounded parts. */
export const MULTIPART_THRESHOLD = 16 * 1024 ** 2;
const PART_BYTES = 8 * 1024 ** 2;

/**
 * A single large PutObject makes the local SeaweedFS S3 gateway buffer the whole body (a 160 MiB
 * upload grew it by ~180 MB and its 384 MiB cgroup killed it). Multipart keeps both sides bounded to
 * one part. Abandoned uploads are aborted so no orphaned parts remain.
 */
async function multipartPut(client: S3Client, bucket: string, key: string, body: Readable, mime: string, sha256?: string) {
  const {UploadId} = await client.send(new CreateMultipartUploadCommand({Bucket: bucket, Key: key, ContentType: mime, ...(sha256 ? {Metadata: {sha256}} : {})}));
  const parts: {ETag: string; PartNumber: number}[] = [];
  try {
    let pending: Buffer[] = [], pendingBytes = 0;
    const flush = async () => {
      if (!pendingBytes) return;
      const PartNumber = parts.length + 1, Body = Buffer.concat(pending, pendingBytes);
      pending = [];
      pendingBytes = 0;
      const r = await client.send(new UploadPartCommand({Bucket: bucket, Key: key, UploadId, PartNumber, Body, ContentLength: Body.length}));
      parts.push({ETag: r.ETag!, PartNumber});
    };
    for await (const chunk of body as AsyncIterable<Buffer>) {
      pending.push(chunk);
      pendingBytes += chunk.length;
      if (pendingBytes >= PART_BYTES) await flush();
    }
    await flush();
    await client.send(new CompleteMultipartUploadCommand({Bucket: bucket, Key: key, UploadId, MultipartUpload: {Parts: parts}}));
  } catch (e) {
    await client.send(new AbortMultipartUploadCommand({Bucket: bucket, Key: key, UploadId})).catch(() => {});
    throw e;
  }
}

/**
 * Stream a body of unknown size and digest straight to `key` (multipart, bounded parts), hashing and counting in flight.
 * `inspect` sees every chunk first and may throw (e.g. ZIP magic, size cap) to abort without leaving an object.
 */
export async function putStreamHashed(opts: {key: string; body: Readable; mime: string; inspect?: (chunk: Buffer, seenBefore: number) => void; bucket?: string; client?: S3Client}) {
  const hash = crypto.createHash('sha256');
  let seen = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      try { opts.inspect?.(chunk, seen); } catch (e: any) { return done(e); }
      seen += chunk.length;
      hash.update(chunk);
      done(null, chunk);
    },
  });
  // The meter can fail (inspect throws) before multipartPut starts iterating it, i.e. while CreateMultipartUpload is
  // still in flight; without our own listener that 'error' event is unhandled and kills the coordinator process.
  let failure: Error | undefined;
  meter.on('error', e => { failure ??= e; });
  opts.body.on('error', e => meter.destroy(e));
  opts.body.pipe(meter);
  try {
    await multipartPut(opts.client || s3, opts.bucket || config.bucket, opts.key, meter, opts.mime);
  } catch (e) {
    throw failure ?? e;
  }
  if (failure) throw failure;
  return {size: seen, sha256: hash.digest('hex')};
}

export async function deleteObject(key: string, bucket = config.bucket, client = s3) {
  await client.send(new DeleteObjectCommand({Bucket: bucket, Key: key}));
}

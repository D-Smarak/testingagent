import {Transform, type Readable} from 'node:stream';
import crypto from 'node:crypto';
import {S3Client, CreateBucketCommand, HeadBucketCommand, PutObjectCommand, GetObjectCommand, CopyObjectCommand, DeleteObjectCommand} from '@aws-sdk/client-s3';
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
    await client.send(new PutObjectCommand({Bucket: bucket, Key: incoming, Body: meter, ContentLength: opts.size, ContentType: opts.mime, Metadata: {sha256: opts.sha256}}));
    const actual = hash.digest('hex');
    if (seen !== opts.size) throw new ArtifactStreamError('Artifact size mismatch', 400);
    if (actual !== opts.sha256) throw new ArtifactStreamError('Artifact checksum mismatch', 400);
    await client.send(new CopyObjectCommand({Bucket: bucket, Key: opts.key, CopySource: `${bucket}/${incoming}`, ContentType: opts.mime, Metadata: {sha256: opts.sha256}, MetadataDirective: 'REPLACE'}));
    return {size: seen, sha256: actual};
  } finally {
    await client.send(new DeleteObjectCommand({Bucket: bucket, Key: incoming})).catch(() => {});
  }
}

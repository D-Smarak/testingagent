import {containerEngine} from '../../packages/worker/src/platform/container.ts';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {ListObjectsV2Command, DeleteObjectCommand, DeleteBucketCommand} from '@aws-sdk/client-s3';
import {runtime, digest, DEFAULT_ALLOWED_ORIGINS} from '../../apps/coordinator/src/config.ts';
import {createPool} from '../../apps/coordinator/src/db/pool.ts';
import {migrate} from '../../apps/coordinator/src/db/migrate.ts';
import {createS3, ensureBucket} from '../../apps/coordinator/src/storage.ts';
import {buildApp} from '../../apps/coordinator/src/app.ts';

const integrationPostgres = process.env.TESTINGAGENT_TEST_POSTGRES_CONTAINER ?? 'testingagent-postgres-1';
const integrationPostgresPort = Number(process.env.TESTINGAGENT_TEST_POSTGRES_PORT ?? 15432);
const pg = (args: string[]) => {
  const r = spawnSync(containerEngine(), ['exec', integrationPostgres, ...args]);
  if (r.status !== 0) throw Error(args.join(' ') + ': ' + r.stderr.toString().slice(0, 300));
};

/** A fully isolated coordinator: throwaway database + bucket on the local TestingAgent services. */
export async function setup(opts: {artifactMaxBytes?: number} = {}) {
  const suffix = crypto.randomBytes(5).toString('hex');
  const database = 'testingagent_it_' + suffix, bucket = 'testingagent-it-' + suffix;
  pg(['createdb', '-U', 'testingagent', database]);
  const db = createPool(`postgresql://testingagent:${runtime.databasePassword}@127.0.0.1:${integrationPostgresPort}/${database}`, 4);
  await migrate(db);
  const s3 = createS3();
  await ensureBucket(bucket, s3);
  const app = await buildApp({db, s3, bucket, artifactMaxBytes: opts.artifactMaxBytes ?? 256 * 1024 ** 2, allowedOrigins: DEFAULT_ALLOWED_ORIGINS}, {dashboard: false, logLevel: 'silent'});

  const call = async (identity: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await app.inject({method: method as any, url, headers: {authorization: 'Bearer ' + identity, ...headers}, ...(body === undefined ? {} : {payload: body as any})});
    return {status: r.statusCode, body: r.body ? JSON.parse(r.body) : undefined};
  };
  const admin = (method: string, url: string, body?: unknown) => call(runtime.adminToken, method, url, body);

  async function worker(engines: string[]) {
    const id = crypto.randomUUID(), token = crypto.randomBytes(32).toString('hex');
    await db.query('INSERT INTO workers(id,name,token_hash,capabilities) VALUES($1,$2,$3,$4)', [id, 'it-worker', digest(token), {engines}]);
    return {id, token, call: (method: string, url: string, body?: unknown, headers?: Record<string, string>) => call(token, method, url, body, headers)};
  }

  async function teardown() {
    await app.close();
    await db.end();
    pg(['dropdb', '-U', 'testingagent', '--if-exists', database]);
    for (;;) {
      const page = await s3.send(new ListObjectsV2Command({Bucket: bucket}));
      for (const o of page.Contents ?? []) await s3.send(new DeleteObjectCommand({Bucket: bucket, Key: o.Key!}));
      if (!page.IsTruncated) break;
    }
    await s3.send(new DeleteBucketCommand({Bucket: bucket})).catch(() => {});
  }
  return {app, db, s3, bucket, admin, call, worker, teardown};
}

export const localEnv = {name: 'local', kind: 'local', origin: 'https://localhost:8443', tls: {allowSelfSigned: true}};
export const stagingEnv = {name: 'staging', kind: 'staging', origin: 'https://staging.example.test', safety: {allowFuzz: true}};
export const productionEnv = {name: 'production', kind: 'production', origin: 'https://app.example.test', safety: {requireCanaryAccounts: true, maxRequestsPerMinute: 60}};

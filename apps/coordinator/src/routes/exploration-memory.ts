import {createHash} from 'node:crypto';
import {GetObjectCommand, PutObjectCommand} from '@aws-sdk/client-s3';
import type pg from 'pg';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {assertAllowlistedPackage, maxDataClass, mobileExploreInputSchema, type TargetConfig} from '../../../../packages/contracts/src/index.ts';
import {
  emptyMemory, explorationContributionSchema, exploreMemorySchema, mergeRun,
} from '../../../../packages/contracts/src/exploration-memory.ts';
import {ownsJob, transaction} from '../auth/guards.ts';
import {redact} from '../config.ts';
import type {Deps} from './types.ts';

const URL = '/api/v1/worker/jobs/:id/exploration-memory';
const MAX_BYTES = 8 * 1024 * 1024;
const denied = () => Object.assign(Error('Exploration memory requires a current w10 mobile-explore lease'), {statusCode: 403});

/** A private artifact key derived from the lease and manifest. A job can only access its own app/lane/class. */
async function memoryKey(db: pg.Pool | pg.PoolClient, req: any, id: string) {
  if (req.identity?.role !== 'worker' || !z.uuid().safeParse(req.headers['x-job-fence']).success) throw denied();
  const job = await ownsJob(db, req, id);
  if (job.status !== 'running' || !(new Date(job.lease_until).getTime() > Date.now()) || job.engine !== 'mobile-explore') throw denied();
  const scope = (await db.query(
    'SELECT p.config, e.name, e.kind FROM projects p JOIN environments e ON e.project_id=p.id WHERE p.id=$1 AND e.id=$2',
    [job.project_id, job.environment_id],
  )).rows[0];
  if (!scope || !['local', 'qa', 'staging'].includes(scope.kind)) throw denied();
  const target = (scope.config.targets as TargetConfig[] | undefined)?.find(item =>
    item.kind === 'flutter' && item.environment === scope.name && (!job.target_id || item.id === job.target_id));
  if (target?.kind !== 'flutter' || target.explorer?.carryOver === false) throw denied();
  const input = mobileExploreInputSchema.parse(job.input);
  if ((input.explorerProfile ?? target.explorer?.profile) !== 'w10' ||
    (scope.kind === 'staging' && input.strategy !== 'rule')) throw denied();
  const pkg = assertAllowlistedPackage(job.policy_snapshot?.packageName ?? scope.config.packageName);
  if (!Object.values(target.flavors).some(flavor => flavor?.packageName === pkg)) throw denied();
  const namespace = [job.project_id, job.environment_id, maxDataClass(job.data_class, scope.kind === 'staging' ? 1 : 0),
    target.id, pkg, input.buildSha256];
  return 'exploration-memory/v1/' + createHash('sha256').update(JSON.stringify(namespace)).digest('hex') + '.json';
}

export async function explorationMemoryRoutes(app: FastifyInstance, {db, s3, bucket, artifactMaxBytes}: Deps) {
  const limit = Math.min(MAX_BYTES, artifactMaxBytes);
  const read = async (key: string) => {
    try {
      const object = await s3.send(new GetObjectCommand({Bucket: bucket, Key: key}), {abortSignal: AbortSignal.timeout(5000)});
      if (!object.Body || object.ContentLength === undefined || object.ContentLength > limit) throw Error('Invalid exploration memory size');
      return exploreMemorySchema.parse(JSON.parse(await object.Body.transformToString()));
    } catch (error) {
      if (error instanceof Error && error.name === 'NoSuchKey') return emptyMemory();
      throw error;
    }
  };

  app.get(URL, async (req: any) => read(await memoryKey(db, req, z.uuid().parse(req.params.id))));
  app.post(URL, {bodyLimit: limit}, async (req: any) => {
    const id = z.uuid().parse(req.params.id);
    const key = await memoryKey(db, req, id);
    const delta = explorationContributionSchema.parse(JSON.parse(redact(JSON.stringify(req.body))));
    return transaction(db, async c => {
      // Serialize read-modify-write across workers and coordinator processes. S3 publishes the replacement atomically.
      await c.query("SET LOCAL lock_timeout = '5s'");
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
      const previous = await read(key);
      const merged = mergeRun(previous, id, delta);
      const body = JSON.stringify(merged);
      if (Buffer.byteLength(body) > limit) throw Object.assign(Error('Exploration memory exceeds the configured artifact limit'), {statusCode: 413});
      const lease = await c.query(
        "SELECT id FROM jobs WHERE id=$1 AND worker_id=$2 AND fence=$3 AND status='running' AND lease_until>now() FOR UPDATE",
        [id, req.identity.workerId, req.headers['x-job-fence']],
      );
      if (!lease.rowCount || await memoryKey(c, req, id) !== key) throw denied();
      if (merged !== previous) await s3.send(new PutObjectCommand({
        Bucket: bucket, Key: key, Body: body, ContentType: 'application/json',
      }), {abortSignal: AbortSignal.timeout(5000)});
      return merged;
    });
  });
}

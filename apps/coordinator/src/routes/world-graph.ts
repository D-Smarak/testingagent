import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {buildFamilySchema, worldMergeBatchSchema, worldPlatformSchema} from '../../../../packages/contracts/src/world-graph.ts';
import {admin, ownsJob, transaction} from '../auth/guards.ts';
import {redact} from '../config.ts';
import {assertWorldLane, mergeWorldBatch, worldSnapshot, worldSummary} from '../services/world-graph.ts';
import type {Deps} from './types.ts';

/**
 * W10 X2.1 world-graph routes. Worker routes follow `routes/workers.ts`: the caller must hold the job with the
 * current fence (`ownsJob`), the job must still be running, and the job's environment must be a synthetic lane
 * (kind `local`: the local stack; kind `qa`: qa-clone). The map key's project always comes from the job, never from the body.
 */
const snapshotSchema = z.object({platform: worldPlatformSchema, buildFamily: buildFamilySchema, frontierLimit: z.number().int().min(1).max(500).optional()}).strict();

async function runningSyntheticJob(db: Deps['db'], req: any, jobId: unknown, fence: unknown) {
  if (typeof jobId !== 'string') throw Object.assign(Error('jobId required'), {statusCode: 400});
  const job = await ownsJob(db, req, jobId, fence);
  if (job.status !== 'running') throw Object.assign(Error('Job no longer running'), {statusCode: 409});
  const env = job.environment_id ? (await db.query('SELECT kind FROM environments WHERE id=$1', [job.environment_id])).rows[0] : undefined;
  // Both the live environment row and the policy snapshot taken at job creation must name a synthetic kind (local or qa).
  assertWorldLane(env?.kind);
  assertWorldLane(job.policy_snapshot?.kind ?? env?.kind);
  return job;
}

export async function worldGraphRoutes(app: FastifyInstance, {db, events}: Deps) {
  app.post('/api/v1/worker/world/merge', {bodyLimit: 2 * 1024 * 1024}, async (req: any) => {
    const {jobId, fence, batch} = req.body || {};
    const job = await runningSyntheticJob(db, req, jobId, fence);
    const parsed = worldMergeBatchSchema.parse(batch);
    const clean = worldMergeBatchSchema.parse(JSON.parse(redact(JSON.stringify(parsed))));
    const key = {projectId: job.project_id, platform: clean.platform, buildFamily: clean.buildFamily};
    const summary = await transaction(db, async c => {
      const s = await mergeWorldBatch(c, key, clean, job.id);
      await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'world_merge',$2)", [job.id, {
        platform: key.platform, buildFamily: key.buildFamily, buildId: clean.buildId, buildChanged: s.buildChanged, staled: s.staled,
        cells: s.cells, newEver: s.newEver.length, newForBuild: s.newForBuild.length, edges: s.edges, recipes: s.recipes, recipesReplaced: s.recipesReplaced,
      }]);
      return s;
    });
    events?.publish('world.merged', {projectId: job.project_id, jobId: job.id, platform: key.platform, buildFamily: key.buildFamily, cells: summary.cells, newEver: summary.newEver.length});
    return {ok: true, ...summary};
  });

  app.post('/api/v1/worker/world/snapshot', async (req: any) => {
    const {jobId, fence, ...rest} = req.body || {};
    const job = await runningSyntheticJob(db, req, jobId, fence);
    const q = snapshotSchema.parse(rest);
    return worldSnapshot(db, {projectId: job.project_id, platform: q.platform, buildFamily: q.buildFamily}, {frontierLimit: q.frontierLimit});
  });

  app.get('/api/v1/projects/:id/world', async (req: any) => {
    admin(req);
    if (!z.uuid().safeParse(req.params.id).success) throw Object.assign(Error('Project id must be a uuid'), {statusCode: 400});
    return {families: await worldSummary(db, req.params.id)};
  });
}

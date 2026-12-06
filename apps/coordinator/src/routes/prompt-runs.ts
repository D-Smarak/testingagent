import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {admin} from '../auth/guards.ts';
import {resolveProject} from '../services/qa-platform.ts';
import {startPromptRun} from '../services/prompt-runs.ts';
import type {Deps} from './types.ts';

/**
 * D-42 item 2: the dashboard prompt bar. `POST /api/v1/projects/:name/prompt-runs` plans a plain request and starts it
 * (or, with `dryRun`, only plans it). A web plan is returned unstarted (`status: web`) for the dashboard's web path.
 * A run that cannot start answers 409 with `error` (the reason and the fix in one line), `reason`, `fix` and the plan.
 */
const bodySchema = z.object({
  text: z.string().max(2000),
  platformHint: z.enum(['web', 'android', 'ios']).optional(),
  effort: z.enum(['low', 'medium', 'high']).optional(),
  dryRun: z.boolean().optional(),
}).strict();

export async function promptRunRoutes(app: FastifyInstance, {db}: Deps) {
  app.post('/api/v1/projects/:name/prompt-runs', async (req: any, reply) => {
    admin(req);
    const body = bodySchema.parse(req.body ?? {});
    const project = await resolveProject(db, req.params.name);
    const r = await startPromptRun(db, project, body, 'admin');
    if (r.status === 'refused') return reply.code(409).send({error: `${r.reason} Fix: ${r.fix}`, ...r});
    return r;
  });
}

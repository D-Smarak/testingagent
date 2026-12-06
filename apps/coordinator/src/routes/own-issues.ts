import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {ownIssueUpdateSchema} from '../../../../packages/contracts/src/index.ts';
import {admin} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import {getOwnIssue, listOwnIssues, updateOwnIssue} from '../services/own-issues.ts';
import type {Deps} from './types.ts';

const notFound = () => Object.assign(Error('Unknown TestingAgent issue'), {statusCode: 404});

/**
 * D-42: the lead agent's queue of TestingAgent's own issues (`bin/testingagent own-bugs`, dashboard "Own bugs").
 * Admin only; state changes are audited.
 */
export async function ownIssueRoutes(app: FastifyInstance, {db}: Deps) {
  app.get('/api/v1/own-bugs', async (req: any) => {
    admin(req);
    const q = req.query ?? {};
    const open = q.open === 'true' || q.open === '1' || q.open === '';
    const limit = q.limit === undefined ? undefined : Number(q.limit) || undefined;
    return listOwnIssues(db, {open, limit});
  });
  app.get('/api/v1/own-bugs/:id', async (req: any) => {
    admin(req);
    const issue = await getOwnIssue(db, z.uuid().parse(req.params.id));
    if (!issue) throw notFound();
    return issue;
  });
  app.post('/api/v1/own-bugs/:id/state', async (req: any) => {
    admin(req);
    const id = z.uuid().parse(req.params.id);
    const update = ownIssueUpdateSchema.parse(req.body ?? {});
    const row = await updateOwnIssue(db, id, update);
    if (!row) throw notFound();
    await audit(db, 'admin', 'own-bug.state', id, {state: update.state, labels: update.labels, commit: update.commit});
    return row;
  });
}

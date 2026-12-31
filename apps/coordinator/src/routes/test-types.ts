import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {admin} from '../auth/guards.ts';
import {getTestRun, getTestRunFindings, listTestRuns, planTestRun, resumeTestRun, startTestRun, stopTestRun} from '../services/test-runs.ts';
import {listTestTypes} from '../services/test-types.ts';
import type {Deps} from './types.ts';

const projectQuery = (req: any) => z.string().min(1).max(120).optional().parse(req.query?.project);
const runId = (req: any) => z.uuid().parse(req.params.id);

export async function testTypeRoutes(app: FastifyInstance, {db}: Deps) {
  /** The 64 standard test types with their state, computed from job results on every request. */
  app.get('/api/v1/test-types', async (req: any) => {
    admin(req);
    return listTestTypes(db, projectQuery(req));
  });
  // One request format for every entry point (testRunRequestSchema): the plan is the dry run of the start.
  app.post('/api/v1/test-runs/plan', async (req: any) => {
    admin(req);
    return planTestRun(db, req.body);
  });
  app.post('/api/v1/test-runs', async (req: any) => {
    admin(req);
    return startTestRun(db, req.body, 'admin');
  });
  app.get('/api/v1/test-runs', async (req: any) => {
    admin(req);
    return listTestRuns(db, projectQuery(req));
  });
  app.get('/api/v1/test-runs/:id', async (req: any) => {
    admin(req);
    return getTestRun(db, runId(req));
  });
  app.get('/api/v1/test-runs/:id/findings', async (req: any) => {
    admin(req);
    return getTestRunFindings(db, runId(req));
  });
  app.post('/api/v1/test-runs/:id/stop', async (req: any) => {
    admin(req);
    return stopTestRun(db, runId(req), 'admin');
  });
  app.post('/api/v1/test-runs/:id/resume', async (req: any) => {
    admin(req);
    return resumeTestRun(db, runId(req), 'admin');
  });
}

import type {FastifyInstance} from 'fastify';
import {admin} from '../auth/guards.ts';
import {
  answerDecisionCard,
  createBrdRule,
  enqueueCoverageSweep,
  generateHandoffReport,
  getAnalytics,
  getBrdTraceability,
  getCoverageLedger,
  getJobReplay,
  getKanbanBoard,
  listDecisionCards,
  listQuarantinedTests,
  moveIncidentKanban,
  promoteQuarantinedTest,
  recordQuarantineVerification,
  rejectQuarantinedTest,
  resolveProject,
} from '../services/qa-platform.ts';
import {getPersonaMatrix, getTargetKnowledge, pruneTargetLearned} from '../services/target-knowledge.ts';
import {audit} from '../services/audit.ts';
import type {Deps} from './types.ts';

/**
 * M3/M4/M5 QA platform APIs: Kanban workflow board, Owner Decision Cards, test quarantine &
 * 3/3 promotion pipeline, BRD traceability, unified full-catalog coverage ledger & sweeps,
 * analytics, run replay inspector, and automated handoff gap reports. Admin only.
 */
export async function qaPlatformRoutes(app: FastifyInstance, {db, s3, bucket}: Deps) {
  app.get('/api/v1/projects/:name/kanban', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    return getKanbanBoard(db, project.id);
  });

  app.patch('/api/v1/incidents/:id/kanban', async (req: any) => {
    admin(req);
    const stage = String(req.body?.stage ?? req.body?.kanban_stage ?? '');
    return moveIncidentKanban(db, req.params.id, stage);
  });

  app.get('/api/v1/projects/:name/decision-cards', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    const status = req.query?.status ? String(req.query.status) : undefined;
    return listDecisionCards(db, project.id, status);
  });

  app.post('/api/v1/decision-cards/:id/answer', async (req: any) => {
    admin(req);
    return answerDecisionCard(db, req.params.id, req.body ?? {});
  });

  app.get('/api/v1/projects/:name/quarantine', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    const status = req.query?.status ? String(req.query.status) : undefined;
    return listQuarantinedTests(db, project.id, status);
  });

  app.post('/api/v1/quarantine/:id/verify', async (req: any) => {
    admin(req);
    return recordQuarantineVerification(db, req.params.id, req.body ?? {});
  });

  app.post('/api/v1/quarantine/:id/promote', async (req: any) => {
    admin(req);
    return promoteQuarantinedTest(db, req.params.id, req.body ?? {});
  });

  app.post('/api/v1/quarantine/:id/reject', async (req: any) => {
    admin(req);
    return rejectQuarantinedTest(db, req.params.id, req.body ?? {});
  });

  app.get('/api/v1/projects/:name/brd', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    return getBrdTraceability(db, project.id, project.config);
  });

  app.post('/api/v1/projects/:name/brd', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    return createBrdRule(db, project.id, req.body ?? {});
  });

  app.get('/api/v1/projects/:name/coverage/ledger', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    return getCoverageLedger(db, project.id, project.config, {
      kind: req.query?.kind ? String(req.query.kind) : undefined,
      status: req.query?.status ? String(req.query.status) : undefined,
      search: req.query?.search ? String(req.query.search) : undefined,
    });
  });

  app.post('/api/v1/projects/:name/coverage/sweep', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    return enqueueCoverageSweep(db, project, req.body ?? {});
  });

  app.get('/api/v1/projects/:name/analytics', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    return getAnalytics(db, project.id, project.config);
  });

  app.get('/api/v1/jobs/:id/replay', async (req: any) => {
    admin(req);
    return getJobReplay(db, s3, bucket, req.params.id);
  });

  app.get('/api/v1/projects/:name/handoff-report', async (req: any, reply) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    const result = await generateHandoffReport(db, project.id, project.config, project.name);
    if (String(req.query?.format ?? '') === 'markdown') {
      return reply.type('text/markdown; charset=utf-8').send(result.markdown);
    }
    return result;
  });

  /** M7: target knowledge (memory + SkillTree) with audit chips, read from files (no DB tables). */
  app.get('/api/v1/projects/:name/knowledge', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    return getTargetKnowledge(project.config);
  });

  /** M7: prune auto-distilled Learned bullets only (sha256 precondition; human sections stay byte-identical). */
  app.post('/api/v1/projects/:name/knowledge/learned/prune', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    const result = pruneTargetLearned(project.config, req.body ?? {});
    await audit(db, 'admin', 'knowledge.learned.prune', project.name, {removed: result.removed, ids: (req.body?.ids ?? []).slice(0, 100)});
    return result;
  });

  /** M7: persona × display matrix aggregated from finished mobile-explore jobs. */
  app.get('/api/v1/projects/:name/persona-matrix', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    return getPersonaMatrix(db, project.id);
  });
}

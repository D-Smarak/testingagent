import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {admin} from '../auth/guards.ts';
import {ChatModel, chat, chatStart, chatView} from '../services/chat.ts';
import type {Deps} from './types.ts';

const project = z.string().min(1).max(120), conversation = z.uuid();
const MAX_WAIT_MS = 25_000;

export async function chatRoutes(app: FastifyInstance, {db, chatTimeoutMs}: Deps) {
  const model = new ChatModel(chatTimeoutMs);
  app.get('/api/v1/chat', async (req: any) => {
    admin(req);
    const q = z.object({project, conversation: conversation.optional()}).parse(req.query);
    return chatView(db, q.project, q.conversation);
  });
  app.post('/api/v1/chat', async (req: any) => {
    admin(req);
    return chat(db, model, z.strictObject({project, conversation: conversation.optional(), text: z.string().trim().min(1).max(2000)}).parse(req.body));
  });
  app.post('/api/v1/chat/:conversation/start', async (req: any) => {
    admin(req);
    return chatStart(db, {conversation: conversation.parse(req.params.conversation), request: req.body});
  });
  // The model's sign-in is on a worker: it waits here for a question and brings the answer back.
  app.post('/api/v1/worker/chat/next', async (req: any, reply) => {
    if (!req.identity.workerId) throw Error('Worker required');
    const gone = new AbortController(), onClose = () => { if (!reply.raw.writableFinished) gone.abort(); };
    reply.raw.on('close', onClose);
    try {
      return {question: await model.next(req.identity.workerId, Math.max(0, Math.min(MAX_WAIT_MS, Number(req.body?.waitMs) || 0)), gone.signal)};
    } finally {
      reply.raw.off('close', onClose);
    }
  });
  app.post('/api/v1/worker/chat/answer', async (req: any) => {
    if (!req.identity.workerId) throw Error('Worker required');
    const a = z.strictObject({id: z.uuid(), value: z.record(z.string(), z.unknown()).optional(), error: z.string().max(500).optional()}).parse(req.body);
    return {accepted: model.answer(req.identity.workerId, a.id, a.value ? {value: a.value} : {error: a.error ?? 'No answer'})};
  });
}

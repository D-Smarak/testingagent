import type {FastifyInstance} from 'fastify';
import {decisionRequest, modelsCatalog, modelRequest} from '../models.ts';
import type {Deps} from './types.ts';

export async function modelGatewayRoutes(app: FastifyInstance, _deps: Deps) {
  app.post('/model/v1/chat/completions', {bodyLimit: 8 * 1024 * 1024}, async (req: any, reply) => {
    const response = await modelRequest(req.identity.jobId, req.body);
    if (!req.body.stream) return response;
    // Pi/OpenAI-compatible clients may request streaming; replay the settled response as SSE chunks.
    reply.type('text/event-stream').header('Cache-Control', 'no-cache');
    const base = {id: response.id, object: 'chat.completion.chunk', created: response.created, model: response.model};
    const chunks: any[] = response.choices.map((c: any) => ({
      ...base,
      choices: [{index: c.index || 0, delta: {...c.message, tool_calls: c.message.tool_calls?.map((t: any, i: number) => ({...t, index: i}))}, finish_reason: c.finish_reason}],
    }));
    chunks.push({...base, choices: [], usage: response.usage});
    return reply.send(chunks.map(c => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n');
  });
  app.post('/model/v1/systemone', {bodyLimit: 2 * 1024 * 1024}, async (req: any) => decisionRequest(req.identity.jobId, req.body));
  app.get('/model/v1/models', async () => modelsCatalog());
}

import {subscriptionStructured, jobModelAccess, type CliSchema} from '../../repair/codex-review.ts';
import {chat, type ChatResult} from '../../shared/model.ts';
import {redactText} from '../../shared/redact.ts';
import {subscriptionExplorerModel} from '../web/index.ts';

type Structured = (model: string, prompt: string, schema: CliSchema, opts: Parameters<typeof subscriptionStructured>[3]) => Promise<{value: Record<string, unknown>}>;

/**
 * The picture review asks the gateway's vision model. An install without one gets the same questions answered by the
 * owner's subscription CLI, when the job may use it. The first "unavailable" of the gateway decides for the whole job.
 */
export function visionThroughSubscription(job: any, o: {model?: string; gateway?: typeof chat; structured?: Structured} = {}): typeof chat {
  const model = o.model ?? subscriptionExplorerModel(job), gateway = o.gateway ?? chat, structured = o.structured ?? subscriptionStructured;
  let useCli = false;
  return async (session, body, opts = {}) => {
    if (!useCli) {
      const answer = await gateway(session, body, opts);
      if (answer.ok || !answer.unavailable || !model) return answer;
      useCli = true;
    }
    const tool = body.tools[0].function, texts: string[] = [], images: string[] = [];
    for (const m of body.messages) for (const part of Array.isArray(m.content) ? m.content : [{type: 'text', text: String(m.content)}]) {
      if (part.type === 'image_url') images.push(String(part.image_url.url).replace(/^data:image\/png;base64,/, ''));
      else texts.push(part.text);
    }
    try {
      const {value} = await structured(model!, [...texts, `You have no tools here. Instead of calling ${tool.name}, return its arguments as JSON.`].join('\n\n'), tool.parameters, {access: jobModelAccess(job), timeoutMs: opts.timeoutMs ?? 120_000, signal: opts.signal, images});
      return {ok: true, servedBy: model, structuredVerdict: true, message: {tool_calls: [{type: 'function', function: {name: tool.name, arguments: JSON.stringify(value)}}]}} satisfies ChatResult;
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      return {ok: false, status: 0, unavailable: true, error: redactText(String((e as Error).message ?? e)).slice(0, 200)};
    }
  };
}

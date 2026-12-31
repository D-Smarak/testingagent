import type {ChatQuestion} from '../../contracts/src/chat.ts';
import {subscriptionStructured, subscriptionUsable} from './repair/codex-review.ts';
import {safeText} from './runtime.ts';

/** Below the coordinator's own limit, so a slow call ends here with its reason. */
const ANSWER_TIMEOUT_MS = 50_000;
type Post = (url: string, body: unknown, opts?: {timeoutMs?: number; signal?: AbortSignal}) => Promise<any>;
type Structured = (model: string, prompt: string, schema: ChatQuestion['schema'], opts: {access: ChatQuestion['access']; timeoutMs: number; signal?: AbortSignal}) => Promise<{value: Record<string, unknown>}>;

/** One chat question: the sandboxed subscription CLI fills in the form. A refusal or an error goes back as text. */
export async function answerChat(q: ChatQuestion, signal?: AbortSignal, structured: Structured = subscriptionStructured, usable: typeof subscriptionUsable = subscriptionUsable) {
  if (!usable(q.model, q.access)) return {id: q.id, error: `${q.model} may not be used for this project now (no live probe, or not approved for its data)`};
  try {
    return {id: q.id, value: (await structured(q.model, q.prompt, q.schema, {access: q.access, timeoutMs: ANSWER_TIMEOUT_MS, signal})).value};
  } catch (e) {
    return {id: q.id, error: safeText(String((e as Error).message ?? e)).slice(0, 400)};
  }
}

/** Beside the job lanes, so a question about a run is answered while that run is going on. */
export async function chatLoop(post: Post, signal: AbortSignal, waitMs: number) {
  while (!signal.aborted) {
    try {
      const {question} = await post('/api/v1/worker/chat/next', {waitMs}, {timeoutMs: waitMs + 15_000, signal});
      if (question) await post('/api/v1/worker/chat/answer', await answerChat(question, signal));
    } catch (e) {
      if (signal.aborted) return;
      // An older coordinator without chat, or a restart: ask again later.
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

import crypto from 'node:crypto';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import {subscriptionStructured, type CliSchema, type ModelAccess} from '../../repair/codex-review.ts';
import {SUSPICION} from './explorer.ts';
import {TokenBudget} from '../../../../contracts/src/team.ts';
import {redactText} from '../../shared/redact.ts';

/**
 * Lets the web explorer child use the owner's subscription CLIs. The child runs isolated (private HOME, cleared
 * environment) and only knows how to ask a gateway for one `choose_action` tool call, so the worker serves that one
 * request shape on a random loopback port for the length of the job and answers it from the sandboxed CLI. The CLI
 * sign-in never reaches the child. The port needs a per-job token, and the test browser cannot resolve it (egress.ts).
 */
type Structured = (model: string, prompt: string, schema: CliSchema, opts: {access: ModelAccess; timeoutMs?: number; signal?: AbortSignal}) => Promise<{value: Record<string, unknown>; tokens?: number; usage?: {usd?: number}}>;
export type RelayStats = {model: string; answered: number; answerMs: number[]; failed: number; stopped: boolean; lastError?: string; tokens?: number};

/** Below the child's own 60 s request limit, so the CLI is stopped before the child gives up on it. */
const CALL_TIMEOUT_MS = 55_000;
/** A signed-out or used-up plan fails every call the same way: stop asking and let the explorer use its fixed order. */
const MAX_CONSECUTIVE_FAILURES = 2;
const MAX_BODY = 200_000;

/** The explorer's forced `choose_action` request as one prompt and a strict answer schema. */
export function choiceRequest(body: any): {prompt: string; schema: CliSchema} {
  const ids = body?.tools?.[0]?.function?.name === 'choose_action' ? body.tools[0].function.parameters?.properties?.actionId?.enum : undefined;
  if (!Array.isArray(ids) || !ids.length || !ids.every((i: unknown) => typeof i === 'string')) throw Error('Only the choose_action request is served');
  const messages = (Array.isArray(body.messages) ? body.messages : []).map((m: any) => String(m?.content ?? ''));
  return {
    prompt: [...messages, 'You have no tools here. Instead of calling choose_action, return JSON: actionId (exactly one candidate id), reason (one short sentence), text (what to type for a textbox action, the option for a select-field, a number of days from today for a date-field, otherwise null), suspicion (' + SUSPICION + '), goalReached (true only when the page now shows that the operator goal is done).'].join('\n\n'),
    schema: {type: 'object', properties: {actionId: {type: 'string', enum: ids}, reason: {type: 'string'}, text: {type: ['string', 'null']}, suspicion: {type: ['string', 'null']}, goalReached: {type: 'boolean'}}, required: ['actionId', 'reason', 'text', 'suspicion', 'goalReached'], additionalProperties: false},
  };
}

export async function startSubscriptionRelay(o: {model: string; access: ModelAccess; signal?: AbortSignal; structured?: Structured; budget?: TokenBudget}) {
  const structured: Structured = o.structured ?? subscriptionStructured;
  const token = crypto.randomBytes(32).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const stats: RelayStats = {model: o.model, answered: 0, answerMs: [], failed: 0, stopped: false};
  const budget = o.budget ?? new TokenBudget();
  const closing = new AbortController();
  let consecutive = 0;
  const server = http.createServer(async (req, res) => {
    const reply = (code: number, value: unknown) => void (res.destroyed || res.writeHead(code, {'content-type': 'application/json'}).end(JSON.stringify(value)));
    const given = Buffer.from(String(req.headers.authorization ?? ''));
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return reply(401, {error: 'unauthorized'});
    if (req.method !== 'POST' || req.url !== '/chat/completions') return reply(404, {error: 'not found'});
    // The explorer goes on in its fixed order, which needs no tokens.
    if (!stats.stopped && !budget.open) Object.assign(stats, {stopped: true, lastError: `The limit on model use of this job is reached (${budget.spent} of ${budget.max})`});
    if (stats.stopped) return reply(503, {error: 'model unavailable'});
    let request: ReturnType<typeof choiceRequest>;
    try {
      let text = '';
      for await (const chunk of req.setEncoding('utf8')) if ((text += chunk).length > MAX_BODY) throw Error('Request too large');
      request = choiceRequest(JSON.parse(text));
    } catch (error) {
      return reply(400, {error: (error as Error).message.slice(0, 200)});
    }
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    try {
      const signal = AbortSignal.any([gone.signal, closing.signal, ...(o.signal ? [o.signal] : [])]);
      const started = performance.now();
      const {value, tokens, usage} = await structured(o.model, request.prompt, request.schema, {access: o.access, timeoutMs: CALL_TIMEOUT_MS, signal});
      const elapsedMs = Math.round(performance.now() - started);
      const answer = Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null));
      consecutive = 0;
      stats.answered++;
      stats.answerMs.push(elapsedMs);
      budget.add(tokens, usage?.usd);
      if (tokens) stats.tokens = (stats.tokens ?? 0) + tokens;
      reply(200, {model: o.model, choices: [{message: {tool_calls: [{type: 'function', function: {name: 'choose_action', arguments: JSON.stringify(answer)}}]}}]});
    } catch (error) {
      stats.failed++;
      budget.add();
      stats.lastError = redactText(String((error as Error).message ?? error)).slice(0, 400);
      stats.stopped = ++consecutive >= MAX_CONSECUTIVE_FAILURES;
      reply(503, {error: 'model unavailable'});
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    gatewayUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token, stats,
    async close() {
      closing.abort();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

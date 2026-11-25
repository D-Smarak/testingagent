import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {redact} from '../config.ts';
import {admin} from '../auth/guards.ts';
import type {BusEvent} from '../services/event-bus.ts';
import type {Deps} from './types.ts';

/** Event ids are `<boot epoch>.<seq>`: a resume across a coordinator restart is detected and answered with `bus.reset`. */
const EPOCH = crypto.randomBytes(4).toString('hex');
export const SSE_HEARTBEAT_MS = 15_000;
export const STREAM_TYPES = ['job.updated', 'job.step', 'job.event', 'incident.updated', 'decision_card.created', 'decision_card.updated',
  'experiment.updated', 'worker.heartbeat', 'session.command', 'lease.released', 'bus.reset'] as const;

export function parseLastEventId(value: unknown): {epoch: string; seq: number} | undefined {
  if (typeof value !== 'string') return undefined;
  const m = /^([0-9a-f]{8})\.(\d{1,12})$/.exec(value.trim());
  return m ? {epoch: m[1], seq: Number(m[2])} : undefined;
}

/** One SSE frame. Data is JSON on a single line (no raw newlines can split a frame) and redacted again on the way out. */
export function sseFrame(e: BusEvent) {
  return `id: ${EPOCH}.${e.id}\nevent: ${e.type}\ndata: ${redact(JSON.stringify({...e.data, at: e.at}))}\n\n`;
}

export async function eventRoutes(app: FastifyInstance, {events}: Deps) {
  // Open streams are ended on shutdown so `app.close()` never waits on a long-lived SSE response.
  const open = new Set<import('node:http').ServerResponse>();
  app.addHook('preClose', async () => {
    for (const res of open) res.end();
    open.clear();
  });
  /**
   * `GET /api/v1/events/stream` — admin cookie or bearer only (worker and model tokens are refused by the auth hook).
   * Optional filters: `types=job.updated,job.step` and `jobId=<uuid>`. Resume with the `Last-Event-ID` header (EventSource
   * does this on reconnect) or `?lastEventId=`. A gap the ring buffer cannot fill is sent as `bus.reset`.
   */
  app.get('/api/v1/events/stream', async (req: any, reply) => {
    admin(req);
    if (!events) throw Object.assign(Error('Event stream unavailable'), {statusCode: 503});
    const types = new Set(String(req.query?.types ?? '').split(',').map(s => s.trim()).filter(t => (STREAM_TYPES as readonly string[]).includes(t)));
    const jobId = /^[0-9a-f-]{36}$/i.test(String(req.query?.jobId ?? '')) ? String(req.query.jobId) : undefined;
    const wanted = (e: BusEvent) => e.type === 'bus.reset' || ((!types.size || types.has(e.type)) &&
      (!jobId || e.data.jobId === jobId || (e.type === 'job.updated' && e.data.id === jobId)));

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 2000\n: connected ${EPOCH}.${events.lastId()}\n\n`);
    const resume = parseLastEventId(req.headers['last-event-id'] ?? req.query?.lastEventId);
    if (resume) {
      const missed = resume.epoch === EPOCH ? events.since(resume.seq) : undefined;
      if (!missed) res.write(sseFrame({id: events.lastId(), at: Date.now(), type: 'bus.reset', data: {reason: resume.epoch === EPOCH ? 'resume-gap' : 'coordinator-restarted'}}));
      else for (const e of missed) if (wanted(e)) res.write(sseFrame(e));
    }
    const onEvent = (e: BusEvent) => {
      if (wanted(e)) res.write(sseFrame(e));
    };
    events.on('event', onEvent);
    const heartbeat = setInterval(() => res.write(`: ping ${Date.now()}\n\n`), SSE_HEARTBEAT_MS);
    heartbeat.unref();
    open.add(res);
    const close = () => {
      clearInterval(heartbeat);
      events.off('event', onEvent);
      open.delete(res);
    };
    res.on('close', close);
    res.on('error', close);
  });

  /** Bus status for doctor/dashboard: LISTEN connection state and reconnect count. */
  app.get('/api/v1/events/status', async (req: any) => {
    admin(req);
    return {connected: !!events?.connected, resets: events?.resets ?? 0, lastId: events ? `${EPOCH}.${events.lastId()}` : null, listeners: events?.listenerCount('event') ?? 0};
  });
}

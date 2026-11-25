import {EventEmitter} from 'node:events';
import pg from 'pg';

/**
 * M9 coordinator EventBus: one dedicated `LISTEN ta_coordinator_events` connection (database triggers from migration 0008
 * emit at commit), plus in-process events (worker heartbeats). Consumers: the worker lease long-poll (instant dispatch),
 * the SSE stream (`/api/v1/events/stream`) and interactive session command routing.
 *
 * Payloads carry identifiers and states; `job.step` data was redacted by the worker route before insert. The bus keeps a
 * bounded ring buffer so SSE clients resume with `Last-Event-ID`; a gap (buffer overrun or LISTEN reconnect) is
 * announced as `bus.reset` so clients reconcile with one full read instead of silently missing changes.
 */
export const CHANNEL = 'ta_coordinator_events';
export type BusEvent = {id: number; at: number; type: string; data: Record<string, unknown>};

const TYPES: Record<string, (raw: any) => string> = {
  job: () => 'job.updated',
  job_event: raw => (raw.k === 'step' ? 'job.step' : 'job.event'),
  incident: () => 'incident.updated',
  decision_card: raw => (raw.op === 'INSERT' ? 'decision_card.created' : 'decision_card.updated'),
  experiment: () => 'experiment.updated',
  session_command: () => 'session.command',
  lease: () => 'lease.released',
};

/** Map a raw trigger payload to a typed, compact envelope. Unknown payloads are dropped (fail closed). */
export function envelopeFromNotification(text: string): {type: string; data: Record<string, unknown>} | undefined {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  const kind = typeof raw?.t === 'string' ? TYPES[raw.t] : undefined;
  if (!kind) return undefined;
  const data: Record<string, unknown> = {};
  const names: Record<string, string> = {id: 'id', p: 'projectId', s: 'status', l: 'lane', e: 'engine', j: 'jobId', k: 'kind', d: 'data', n: 'name', op: 'op'};
  for (const [short, long] of Object.entries(names)) if (raw[short] !== undefined && raw[short] !== null) data[long] = raw[short];
  if (raw.t === 'experiment' && typeof raw.k === 'string') {
    data.experimentKey = raw.k;
    delete data.kind;
  }
  return {type: kind(raw), data};
}

export class EventBus extends EventEmitter {
  private client?: pg.Client;
  private seq = 0;
  private ring: BusEvent[] = [];
  private stopped = false;
  private reconnectTimer?: NodeJS.Timeout;
  private backoffMs = 250;
  connected = false;
  /** Count of LISTEN connection losses since start (each is announced as `bus.reset`). */
  resets = 0;

  constructor(private readonly connect: () => pg.Client, private readonly ringSize = 2000) {
    super();
    this.setMaxListeners(0);
  }

  static fromPool(pool: pg.Pool) {
    const options = (pool as any).options ?? {};
    return new EventBus(() => new pg.Client({connectionString: options.connectionString, host: options.host, port: options.port,
      user: options.user, password: options.password, database: options.database, connectionTimeoutMillis: 5000, keepAlive: true}));
  }

  async start() {
    this.stopped = false;
    await this.open();
    return this;
  }

  private async open() {
    const client = this.connect();
    client.on('notification', message => {
      if (message.channel !== CHANNEL || !message.payload) return;
      const envelope = envelopeFromNotification(message.payload);
      if (envelope) this.publish(envelope.type, envelope.data);
    });
    const lost = () => {
      if (this.client !== client) return;
      this.client = undefined;
      this.connected = false;
      client.removeAllListeners();
      client.end().catch(() => undefined);
      if (this.stopped) return;
      this.resets++;
      this.publish('bus.reset', {reason: 'listen-connection-lost'});
      this.scheduleReconnect();
    };
    client.on('error', lost);
    client.on('end', lost);
    try {
      await client.connect();
      await client.query(`LISTEN ${CHANNEL}`);
    } catch (e) {
      client.removeAllListeners();
      await client.end().catch(() => undefined);
      if (this.stopped) return;
      this.scheduleReconnect();
      throw e;
    }
    this.client = client;
    this.connected = true;
    this.backoffMs = 250;
  }

  private scheduleReconnect() {
    if (this.reconnectTimer || this.stopped) return;
    const wait = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 10_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.open().then(() => this.publish('bus.reset', {reason: 'listen-reconnected'})).catch(() => undefined);
    }, wait);
    this.reconnectTimer.unref();
  }

  /** Publish an in-process event (also how LISTEN notifications enter the bus). */
  publish(type: string, data: Record<string, unknown>): BusEvent {
    const event = {id: ++this.seq, at: Date.now(), type, data};
    this.ring.push(event);
    if (this.ring.length > this.ringSize) this.ring.splice(0, this.ring.length - this.ringSize);
    this.emit('event', event);
    return event;
  }

  /** Events after `id`, or `undefined` when the buffer no longer reaches back that far (client must reconcile). */
  since(id: number): BusEvent[] | undefined {
    if (id >= this.seq) return [];
    const first = this.ring[0];
    if (!first || id < first.id - 1) return undefined;
    return this.ring.filter(e => e.id > id);
  }

  lastId() {
    return this.seq;
  }

  /**
   * Resolve with the first event matching `predicate` within `ms`, or `undefined` on timeout/abort. The listener is
   * always removed, so an abandoned long-poll never leaks a subscription.
   */
  waitFor(predicate: (e: BusEvent) => boolean, ms: number, signal?: AbortSignal): Promise<BusEvent | undefined> {
    return new Promise(resolve => {
      let timer: NodeJS.Timeout | undefined;
      const done = (value: BusEvent | undefined) => {
        if (timer) clearTimeout(timer);
        this.off('event', onEvent);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onEvent = (e: BusEvent) => {
        if (e.type === 'bus.reset' || predicate(e)) done(e);
      };
      const onAbort = () => done(undefined);
      if (signal?.aborted) return resolve(undefined);
      this.on('event', onEvent);
      signal?.addEventListener('abort', onAbort, {once: true});
      timer = setTimeout(() => done(undefined), Math.max(0, ms));
    });
  }

  async stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const client = this.client;
    this.client = undefined;
    this.connected = false;
    if (client) {
      client.removeAllListeners();
      await client.end().catch(() => undefined);
    }
    this.removeAllListeners('event');
  }
}

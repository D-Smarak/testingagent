import {Agent, fetch as undiciFetch} from 'undici';
import {setTimeout as delay} from 'node:timers/promises';
import {correlationHeaders} from './correlation.ts';
import {redactBody, redactUrl} from './redact.ts';
import type {LeaseGuard} from '../lease.ts';
import {isLoopbackKind} from '../../../contracts/src/environment.ts';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
export type Exchange = {method: string; url: string; status: number; ms: number; identity?: string; bodySnippet?: string};
export class PolicyRefusal extends Error {}

/**
 * HTTP client for one target environment. Self-signed TLS only for `local`; request rate capped by the
 * environment policy; mutating verbs refused unless policy allows them (explicit auth calls excepted);
 * every exchange recorded with redacted metadata.
 */
export class TargetClient {
  readonly exchanges: Exchange[] = [];
  private readonly dispatcher: Agent;
  private readonly minGapMs: number;
  private nextSlot = 0;
  constructor(
    readonly origin: string,
    private readonly job: {id: string; environment?: any},
    private readonly opts: {guard?: LeaseGuard; signal?: AbortSignal; connections?: number} = {},
  ) {
    const env = job.environment ?? {kind: 'local', safety: {}, config: {}};
    const insecure = isLoopbackKind(env.kind) && env.config?.tls?.allowSelfSigned === true;
    this.dispatcher = new Agent({connect: {rejectUnauthorized: !insecure}, connections: opts.connections ?? 16});
    this.minGapMs = 60000 / Math.max(1, env.safety?.maxRequestsPerMinute ?? 120);
  }
  /** Per-identity credential headers for cookie / API-key recipes; requests pass `token: 'identity:<role>'`. Never logged. */
  readonly credentialHeaders = new Map<string, Record<string, string>>();
  get mutatingAllowed() {
    return this.job.environment?.safety?.allowMutatingHttp === true;
  }
  async request(method: string, path: string, opts: {body?: unknown; token?: string; identity?: string; headers?: Record<string, string>; auth?: boolean; raw?: boolean; timeoutMs?: number; parallel?: boolean; maxResponseBytes?: number} = {}) {
    method = method.toUpperCase();
    if (!SAFE.has(method) && !opts.auth && !this.mutatingAllowed) throw new PolicyRefusal(`Mutating ${method} refused by environment policy`);
    this.opts.guard?.assertValid();
    if (this.opts.signal?.aborted) throw Error('Job aborted');
    if (!opts.parallel) {
      const now = Date.now();
      const slot = Math.max(now, this.nextSlot);
      this.nextSlot = slot + this.minGapMs;
      const wait = slot - now;
      if (wait > 0) await delay(wait, undefined, {signal: this.opts.signal});
    }
    const signal = AbortSignal.any([AbortSignal.timeout(opts.timeoutMs ?? 20000), ...(this.opts.signal ? [this.opts.signal] : [])]);
    signal.throwIfAborted();
    this.opts.guard?.assertValid();
    const url = /^https?:/.test(path) ? path : this.origin + path;
    if (new URL(url).origin !== new URL(this.origin).origin) throw new PolicyRefusal('Request outside the target origin refused');
    const headers: Record<string, string> = {accept: 'application/json', ...correlationHeaders(this.job.id), ...(opts.headers ?? {})};
    if (opts.token?.startsWith('identity:')) Object.assign(headers, this.credentialHeaders.get(opts.token.slice(9)) ?? {});
    else if (opts.token) headers.authorization = 'Bearer ' + opts.token;
    let body: string | Uint8Array | undefined;
    if (opts.body !== undefined) {
      body = typeof opts.body === 'string' || opts.body instanceof Uint8Array ? opts.body : JSON.stringify(opts.body);
      headers['content-type'] ??= 'application/json';
    }
    const started = performance.now();
    const r = await undiciFetch(url, {method, headers, body, dispatcher: this.dispatcher, redirect: 'manual', signal});
    const headerMs = Math.round(performance.now() - started);
    // An event stream never ends: its status, type and first event are the answer.
    const stream = /^text\/event-stream\b/i.test(r.headers.get('content-type') ?? '');
    const limited = stream ? await firstEvent(r.body) : opts.maxResponseBytes === undefined ? undefined : await boundedText(r.body, opts.maxResponseBytes);
    const text = limited?.text ?? await r.text();
    const ms = Math.round(performance.now() - started);
    const exchange: Exchange = {method, url: redactUrl(url), status: r.status, ms, identity: opts.identity,
      bodySnippet: r.status >= 400 && opts.maxResponseBytes === undefined ? redactBody(text, 600) : undefined};
    this.exchanges.push(exchange);
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {}
    return {status: r.status, headers: Object.fromEntries(r.headers), cookies: r.headers.getSetCookie(), text, json, headerMs, ms,
      bytes: limited?.bytes ?? Buffer.byteLength(text), truncated: limited?.truncated ?? false, stream};
  }
  async close() {
    await this.dispatcher.close();
  }
}

async function boundedText(body: AsyncIterable<Uint8Array> | null, limit: number) {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (body) for await (const chunk of body) {
    if (bytes + chunk.byteLength > limit) return {text: '', bytes: bytes + chunk.byteLength, truncated: true};
    chunks.push(chunk);
    bytes += chunk.byteLength;
  }
  return {text: Buffer.concat(chunks).toString('utf8'), bytes, truncated: false};
}

/** What an event stream sends first, or nothing when it stays silent for a second. Leaving the stream closes it. */
async function firstEvent(body: {getReader(): any} | null) {
  const reader = body?.getReader();
  if (!reader) return {text: '', bytes: 0, truncated: false};
  try {
    const first = await Promise.race([reader.read().then((r: {value?: Uint8Array}) => r.value, () => undefined) as Promise<Uint8Array | undefined>, delay(1000, undefined)]);
    return {text: first ? Buffer.from(first).toString('utf8').slice(0, 65_536) : '', bytes: first?.byteLength ?? 0, truncated: false};
  } finally { await reader.cancel().catch(() => {}); }
}

import {isLoopbackHost} from '../../../contracts/src/index.ts';

/**
 * Minimal Mailpit REST client for local email flows (sign-up OTPs, password resets, verification links).
 * Loopback only: mail captured by a local Mailpit never leaves the machine. Message bodies are returned to the
 * caller for extraction and are never logged here.
 */
export type MailSummary = {ID: string; Subject: string; To: {Address: string}[]; Created: string};
export type MailMessage = MailSummary & {Text: string; HTML: string};

export class Mailpit {
  readonly base: string;
  constructor(base: string, private readonly fetcher: typeof fetch = fetch) {
    const url = new URL(base);
    if (!['http:', 'https:'].includes(url.protocol) || !isLoopbackHost(url.hostname)) throw Error('Mailpit must be reached on a loopback address');
    this.base = url.origin;
  }
  private async call(method: string, path: string, body?: unknown) {
    const r = await this.fetcher(this.base + path, {method, headers: body === undefined ? {} : {'content-type': 'application/json'}, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000)});
    if (!r.ok) throw Error(`Mailpit ${method} ${path.split('?')[0]} returned HTTP ${r.status}`);
    return r.status === 204 ? undefined : r.headers.get('content-type')?.includes('json') ? r.json() : r.text();
  }
  async info() {
    return (await this.call('GET', '/api/v1/info')) as {Version: string; Messages: number};
  }
  /** Messages matching a Mailpit search query (e.g. `to:"a@b.test" subject:"reset"`), newest first. */
  async search(query: string, limit = 20): Promise<MailSummary[]> {
    const j: any = await this.call('GET', `/api/v1/search?query=${encodeURIComponent(query)}&limit=${limit}`);
    return j?.messages ?? [];
  }
  async message(id: string): Promise<MailMessage> {
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(id)) throw Error('Invalid Mailpit message id');
    return (await this.call('GET', '/api/v1/message/' + id)) as MailMessage;
  }
  /** Poll until a message for `to` (optionally matching subject) created at/after `since` arrives. */
  async waitForMessage(opts: {to: string; subject?: string; since?: Date; timeoutMs?: number; pollMs?: number; signal?: AbortSignal}): Promise<MailMessage> {
    const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
    const query = `to:"${opts.to.replace(/"/g, '')}"` + (opts.subject ? ` subject:"${opts.subject.replace(/"/g, '')}"` : '');
    for (;;) {
      opts.signal?.throwIfAborted();
      const hit = (await this.search(query)).find(m => !opts.since || Date.parse(m.Created) >= opts.since.getTime() - 1000);
      if (hit) return this.message(hit.ID);
      if (Date.now() >= deadline) throw Error(`No email for ${opts.to.replace(/^[^@]+/, '***')} within ${Math.round((opts.timeoutMs ?? 30_000) / 1000)} s`);
      await new Promise(r => setTimeout(r, opts.pollMs ?? 500));
    }
  }
  /** Delete specific messages, or (no ids) everything — only ever call that on a TestingAgent-owned Mailpit. */
  async clear(ids?: string[]) {
    await this.call('DELETE', '/api/v1/messages', ids ? {IDs: ids} : undefined);
  }
}

/** The named values of a link, from its query and its fragment, for example the token of an invitation. */
export function linkParams(link: string): Record<string, string> {
  const url = new URL(link);
  return Object.fromEntries([...url.searchParams, ...new URLSearchParams(url.hash.slice(1))]);
}

/** Every message for `to` that arrived at or after `since`, newest first, with its text. The search is loose, so each hit is checked again. */
export async function matchingMail(box: Mailpit, want: {to: string; subject?: string; has?: string; since: Date}) {
  const quoted = (s: string) => `"${s.replace(/"/g, '')}"`;
  const hits = (await box.search(`to:${quoted(want.to)}` + (want.subject ? ` subject:${quoted(want.subject)}` : ''), 50)).filter(m => Date.parse(m.Created) >= want.since.getTime()
    && m.To.some(t => t.Address.toLowerCase() === want.to.toLowerCase()) && (!want.subject || m.Subject.toLowerCase().includes(want.subject.toLowerCase())));
  const found = await Promise.all(hits.map(async m => {
    const full = await box.message(m.ID), text = full.Text || decodeEntities((full.HTML ?? '').replace(/<[^>]+>/g, ' '));
    const {otp, links} = extractOtpOrLink(full);
    return {to: want.to, subject: m.Subject, text, otp, links, params: Object.assign({}, ...links.map(linkParams))};
  }));
  return want.has ? found.filter(m => `${m.subject}\n${m.text}`.includes(want.has!)) : found;
}

const decodeEntities = (s: string) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/**
 * Pull a one-time code and links out of a message. The OTP is the first 4–8 digit group that follows a code-like
 * word (code, OTP, PIN, verification) — falling back to a lone digit group in the text; `digits` pins its length.
 */
export function extractOtpOrLink(message: Pick<MailMessage, 'Text' | 'HTML'>, opts: {digits?: number; linkHost?: string} = {}) {
  const text = message.Text || decodeEntities((message.HTML ?? '').replace(/<[^>]+>/g, ' '));
  const len = opts.digits ? `{${opts.digits}}` : '{4,8}';
  const near = new RegExp(`(?:code|otp|pin|passcode|verification|one[- ]time)[^0-9]{0,40}?\\b(\\d${len})\\b`, 'i');
  const lone = new RegExp(`\\b(\\d${len})\\b`);
  const otp = text.match(near)?.[1] ?? text.match(lone)?.[1];
  const links = [...new Set([...`${message.Text ?? ''} ${decodeEntities(message.HTML ?? '')}`.matchAll(/https?:\/\/[^\s"'<>)]+/g)].map(m => m[0].replace(/[.,;:!?]+$/, '')))] // the end of a sentence is not part of its link
    .filter(link => !opts.linkHost || new URL(link).hostname === opts.linkHost);
  return {otp, links};
}

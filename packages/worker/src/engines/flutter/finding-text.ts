/**
 * D-42 — wording for finding titles and details that a developer reads.
 *
 * Rules (owner, 2026-12-06):
 *  - A title or detail never carries user content from the server: usernames, handles, hashtags, captions, song or
 *    video titles, counts, prices or any other free text. A control is named by its role (button, text field, tab)
 *    and the screen it is on. A real label is kept only when it is plain app chrome ("Back", "Send", "Settings"):
 *    every word is in a small fixed UI vocabulary, so a single unknown word (a name such as "Elegance") is masked.
 *  - Endpoints are shown as shapes: ids, uuids, tokens, handles and user-named segments become `:id` / `:param`.
 *  - Free text that must be quoted (an exception line, raw error text) goes through `maskUserText` first.
 * Pure: no I/O, no model calls.
 */
import {isDynamicContentLabel} from './explore-graph.ts';

/**
 * Words that make up app chrome labels. A label whose every word is here is safe to show; anything else is described
 * by its role. Kept small and generic on purpose (UI verbs and nouns, no names).
 */
const UI_WORDS = new Set((
  'a about accept account add all allow and app apply apps archive at audio back balance bell block bookmark browse buy by ' +
  'call camera cancel cart categories category change chat check checkout choose clear close code collapse comment comments ' +
  'confirm connect contact contacts continue copy create current dark delete deny details device dismiss discover done down ' +
  'download drafts edit effect effects email end enter error expand explore favorite favorites feed filter filters find flash ' +
  'flip follow followers following for forgot forward friends from gallery get gift gifts go got grid help hide history home ' +
  'image images in inbox info invite join language later leave light like likes link list live load location lock log login ' +
  'logout mail manage map mark me menu message messages mic microphone more music mute my navigate new next no notification ' +
  'notifications of off ok okay on open options or order orders other page password pause pay payment phone photo photos pin ' +
  'play post posts preferences previous privacy profile publish rate read record redeem refresh register reject reload remove ' +
  'reply report resend reset retry return reveal save scan search see select send settings share shop show sign skip sort ' +
  'sound start stop store stories story submit subscribe support switch tab take tap terms text the theme timer to toggle top ' +
  'trending try turn undo unfollow unlike unmute up update upload user verify video videos view volume wallet watch with yes ' +
  'your zoom reels reel streams stream go-live golive ' +
  // form fields and commerce chrome
  'address age amount bio birthday caption city comment country coupon date description discount display field full gender ' +
  'name note number otp price quantity qty subtotal summary tax time title total username vat'
).split(/\s+/));

/** Role nouns for driver control kinds and accessibility roles. */
const ROLE_NOUN: Record<string, string> = {
  button: 'button', 'icon-button': 'icon button', tap: 'tappable element', textField: 'text field', checkbox: 'checkbox',
  switch: 'switch', tab: 'tab', link: 'link', image: 'image', text: 'text element',
};

export function roleNoun(kind: string | undefined): string {
  return ROLE_NOUN[kind ?? ''] ?? 'control';
}

const article = (noun: string) => (/^[aeiou]/i.test(noun) ? 'an' : 'a');

/** Collapse whitespace and drop the Flutter tab suffix (`Home Tab 1 of 5` → `Home`). */
function tidy(raw: string): string {
  return raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\s+Tab\s+\d+\s+of\s+\d+$/i, '').trim();
}

/**
 * True when a label is, or may be, user content: anything that is not plain app chrome. Fails closed: a label made of
 * words outside the UI vocabulary counts as user content.
 */
export function isUserContentLabel(raw: string): boolean {
  if (/[\r\n]/.test(raw.trim())) return true; // merged semantics ("Name\nCaption") is item content
  const s = tidy(raw);
  if (!s) return true;
  // Single chrome words such as "Share" or "Like" are actions, not the counts `isDynamicContentLabel` looks for.
  if (s.includes(' ') && isDynamicContentLabel(s)) return true;
  if (/[#@]|https?:|www\./i.test(s)) return true;
  if (/[\d०-९]/.test(s)) return true;
  if (s.length > 28 || s.split(' ').length > 4) return true;
  if (/[^\p{L}\s'&/-]/u.test(s)) return true; // emoji, punctuation, symbols
  return !s.toLowerCase().split(/[\s/&-]+/).filter(Boolean).every(w => UI_WORDS.has(w.replace(/'s$/, '')));
}

/** The label if it is plain app chrome, else undefined. */
export function safeLabel(raw: string | undefined): string | undefined {
  if (!raw || isUserContentLabel(raw)) return undefined;
  return tidy(raw);
}

/**
 * A control described without user content: `the "Send" button` for chrome, `a button` (or `a button with
 * user-content label`) otherwise. `unlabelled` when the control has no label at all.
 */
export function describeControl(label: string | undefined, kind?: string): string {
  const noun = roleNoun(kind);
  const raw = (label ?? '').trim();
  if (!raw || /^(?:button|tap|textField|checkbox)@\(/.test(raw)) return `an unlabelled ${noun}`;
  const safe = safeLabel(raw);
  return safe ? `the "${safe}" ${noun}` : `${article(noun)} ${noun} showing user content`;
}

/** Short form for lists and signatures: `"Send" button` or `button`. */
export function controlShort(label: string | undefined, kind?: string): string {
  const safe = safeLabel(label);
  return safe ? `"${safe}" ${roleNoun(kind)}` : roleNoun(kind);
}

/**
 * Mask user content inside free text that is quoted as evidence (exception messages, raw error text): quoted strings,
 * handles, hashtags, e-mails, phone numbers, URLs (kept as host-less path shapes) and long numbers.
 */
export function maskUserText(text: string): string {
  return text
    .replace(/https?:\/\/[^\s/]+(\/[^\s?#"']*)?(?:[?#][^\s"']*)?/gi, (_m, p: string | undefined) => (p ? endpointShape(p) : '<url>'))
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '<email>')
    .replace(/(^|[^\w])@[\p{L}\p{N}_.]{2,}/gu, '$1<handle>')
    .replace(/(^|[^\w&])#[\p{L}\p{N}_]{2,}/gu, '$1<hashtag>')
    .replace(/\+?\d[\d\s-]{7,}\d/g, '<number>')
    .replace(/"[^"\n]{1,200}"/g, '"<text>"')
    .replace(/“[^”\n]{1,200}”/g, '"<text>"')
    .replace(/\b\d{4,}\b/g, '<n>');
}

/** Path segments that carry user-chosen names after them (`/users/<name>`, `/tags/<tag>`). */
const NAMED_PARENTS = /^(?:users?|profiles?|u|members?|creators?|channels?|tags?|hashtags?|usernames?|handles?|songs?|sounds?|tracks?|music|search|q|slug)$/i;
/** Segments after such a parent that are API words, not names. */
const API_WORDS = new Set(('me self current list all search profile profiles follow followers following block blocked report ' +
  'settings posts videos reels likes like comments stats wallet update delete create detail details upload avatar trending ' +
  'popular recent suggested top feed by-username lookup check exists').split(' '));

/**
 * Endpoint shape: host and query dropped; numeric ids, uuids, long hex, opaque tokens, handles and user-named segments
 * become `:id` / `:param`. `/api/v1/users/ram_99/posts/12/` → `/api/v1/users/:param/posts/:id/`.
 */
export function endpointShape(rawPath: string): string {
  const path = rawPath.replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/, 1)[0] || '/';
  const segs = path.split('/');
  const out = segs.map((seg, i) => {
    if (!seg) return seg;
    let s = seg;
    try { s = decodeURIComponent(seg); } catch { /* keep raw */ }
    if (/^:/.test(s) || /^\{[^}]+\}$/.test(s)) return seg; // already a template
    if (/^\d+$/.test(s)) return ':id';
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return ':id';
    if (/^[0-9a-f]{12,}$/i.test(s)) return ':id';
    if (s.length >= 20 && /^[A-Za-z0-9_.=-]+$/.test(s) && /\d/.test(s)) return ':token';
    if (/[@#\s%]/.test(s) || /[^\x20-\x7e]/.test(s)) return ':param';
    if (/\d/.test(s) && /[a-z]/i.test(s) && !/^v\d+$/i.test(s)) return ':param';
    const parent = segs.slice(0, i).reverse().find(x => x);
    if (parent && NAMED_PARENTS.test(parent) && !API_WORDS.has(s.toLowerCase())) return ':param';
    return seg;
  });
  return out.join('/').slice(0, 160);
}

/**
 * An HTTP exchange the app logged: method, endpoint shape and (when the line has them) status and duration.
 * `identity` is a one-way digest of the exact request target (path and query) so two calls can be told identical or
 * not; it is never shown.
 */
export type NetworkLogEvent = {method: string; endpoint: string; status?: number; ms?: number; identity: string};

/** FNV-1a 32-bit, hex: identity of a raw request target without keeping the target. */
function digest(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

const NET_LINE = /\b(GET|POST|PUT|PATCH|DELETE)\s+(?:https?:\/\/[^/\s]+)?(\/[^\s"'<>]{0,300})/;

/**
 * Parse one app log line that carries `METHOD /path`, optionally followed by a status (`200`, `→ 200`,
 * `status=200`, `[200]`) and a duration (`123 ms`, `123ms`, `duration_ms=123`, `1.2s`). Undefined otherwise.
 */
export function parseNetworkLogLine(line: string): NetworkLogEvent | undefined {
  const m = NET_LINE.exec(line);
  if (!m) return undefined;
  const target = m[2].replace(/[),.;:\]]+$/, '');
  const rest = line.slice(m.index + m[1].length + 1).replace(/^\s*(?:https?:\/\/[^/\s]+)?\/[^\s"'<>]*/, '');
  const status = /(?:^|[\s[(→:=,])(?:status[=:\s]*|code[=:\s]*|HTTP\s*)?([1-5]\d\d)(?=$|[\s\]),;])/i.exec(rest);
  const named = /\b(?:duration_ms|elapsed_ms|latency_ms)[=:\s]*(\d+)/i.exec(rest);
  const msm = named ? undefined : /(?:^|[\s(=:,])(\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(rest);
  const ms = named ? Number(named[1]) : msm ? Math.round(Number(msm[1]) * (msm[2].toLowerCase() === 's' ? 1000 : 1)) : undefined;
  return {
    method: m[1],
    endpoint: endpointShape(target),
    identity: digest(`${m[1]} ${target}`),
    ...(status ? {status: Number(status[1])} : {}),
    ...(ms !== undefined && Number.isFinite(ms) ? {ms} : {}),
  };
}

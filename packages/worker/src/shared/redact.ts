/** Redaction applied before anything is persisted as evidence or sent to a model. */
const SENSITIVE_KEY = /pass(word)?|token|secret|access|refresh|otp|pin|authorization|cookie|session|api[_-]?key|private|email|phone|mobile/i;
const SENSITIVE_HEADER = /^(authorization|cookie|set-cookie|proxy-authorization|x-csrf.*|x-xsrf.*|.*token.*|.*secret.*|.*api[-_]?key.*)$/i;

/**
 * Per-process registry of live session-secret values (typed in the dashboard). Every redactText() call replaces them
 * with [SECRET:NAME], so prompts, evidence logs, step events and results cannot carry a value. Values shorter than 4
 * characters are not registered (they would corrupt unrelated text); the JSON-escaped form is replaced too.
 */
const secretValues = new Map<string, {name: string; values: string[]}[]>();
export function registerSecretValues(owner: string, entries: {name: string; value: string}[]) {
  const list = entries.filter(e => e.value.length >= 4).map(e => ({name: e.name, values: [...new Set([e.value, JSON.stringify(e.value).slice(1, -1), encodeURIComponent(e.value)])]}));
  if (list.length) secretValues.set(owner, list);
}
export function unregisterSecretValues(owner: string) {
  secretValues.delete(owner);
}
export function redactSecretValues(s: string): string {
  if (!secretValues.size || !s) return s;
  const all = [...secretValues.values()].flat().flatMap(e => e.values.map(v => ({v, name: e.name}))).sort((a, b) => b.v.length - a.v.length);
  let out = s;
  for (const {v, name} of all) if (out.includes(v)) out = out.split(v).join(`[SECRET:${name}]`);
  return out;
}
/** Redact every string inside a JSON-able value (keys untouched). */
export function redactSecretValuesDeep<T>(value: T, depth = 0): T {
  if (!secretValues.size || depth > 40) return value;
  if (typeof value === 'string') return redactSecretValues(value) as T;
  if (Array.isArray(value)) return value.map(v => redactSecretValuesDeep(v, depth + 1)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactSecretValuesDeep(v, depth + 1)])) as T;
  return value;
}

/** Unix epoch seconds (2017-2033) or milliseconds: `1[5-9]` + 8 or 11 digits, no separators. */
const EPOCH_LIKE = /^1[5-9]\d{8}(?:\d{3})?$/;
const TIMESTAMP_WORD = /(?:time|timestamp|epoch|clock|date|since|until|expir|millis|seconds)/i;
/**
 * Whether the text right before a number names a timestamp: a `key=`/`key:`/`"key": "` whose key is a time word
 * (`deviceSince`, `timestampMs`, `created_at`, `ts`), or a bare time word followed by spaces (`since 1763954123`).
 */
function inTimestampContext(before: string): boolean {
  const keyed = before.match(/([A-Za-z_][\w.-]*)["']?\s*[:=]\s*["']?$/);
  if (keyed) {
    const key = keyed[1];
    return TIMESTAMP_WORD.test(key) || /^(?:ts|t|iat|nbf|exp|at)$/i.test(key) || /(?:_at|At|_ts|Ts|Ms|_ms|Sec|_sec)$/.test(key);
  }
  return /\b(?:since|until|epoch|timestamp|clock|time)\s+$/i.test(before);
}

export function redactText(s: string): string {
  return redactSecretValues(s)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED-JWT]')
    .replace(/\bsk-(?:or-v1-)?[a-zA-Z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\bxpl_[A-Za-z0-9._-]{12,}/g, '[REDACTED-EXPLABS-KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED-GOOGLE-KEY]')
    .replace(/\bAQ\.[0-9A-Za-z_-]{30,}/g, '[REDACTED-GOOGLE-KEY]')
    .replace(/((?:Bearer|Token|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED-EMAIL]')
    // Phone numbers, preserving ISO dates/times, epoch ms timestamps, and Android logcat PID/TID headers.
    .replace(/(?<![\w/.:-])\+?\d[\d -]{8,14}\d(?![\w/.:-])/g, (m, offset: number, full: string) => {
      if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2})?$/.test(m)) return m;
      // Preserve 13-digit Unix epoch ms timestamps (e.g. 1763954123456).
      if (/^1[6-9]\d{11}$/.test(m)) return m;
      // Preserve Android logcat "<epoch.ms> <pid> <tid> <level>" header pairs.
      const before = full.slice(Math.max(0, offset - 20), offset);
      const after = full.slice(offset + m.length, offset + m.length + 12);
      if (/\d{9,10}\.\d{3}\s+$/.test(before) && /^\s+[VDIWEFA]\s/.test(after)) return m;
      // W10 X0.2: preserve 10-digit epoch seconds (and 13-digit ms) when a timestamp key or word precedes them.
      if (EPOCH_LIKE.test(m) && inTimestampContext(full.slice(Math.max(0, offset - 48), offset))) return m;
      return '[REDACTED-PHONE]';
    });
}

export function redactHeaders(headers: Record<string, string> | {name: string; value: string}[]) {
  if (Array.isArray(headers)) return headers.map(h => ({name: h.name, value: SENSITIVE_HEADER.test(h.name) ? '[REDACTED]' : redactText(h.value)}));
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, SENSITIVE_HEADER.test(k) ? '[REDACTED]' : redactText(String(v))]));
}

export function redactJson(value: unknown, depth = 0): unknown {
  if (depth > 12) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.slice(0, 50).map(v => redactJson(v, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        if (SENSITIVE_KEY.test(k) && v !== null) {
          if (typeof v !== 'object') return [k, '[REDACTED]'];
          if (Array.isArray(v)) {
            return [k, v.slice(0, 50).map(item => (item !== null && typeof item !== 'object' ? '[REDACTED]' : redactJson(item, depth + 1)))];
          }
        }
        return [k, redactJson(v, depth + 1)];
      }),
    );
  }
  return typeof value === 'string' ? redactText(value) : value;
}

/** Bounded, redacted snippet of a response body (JSON aware). */
export function redactBody(text: string, max = 2000) {
  try {
    return JSON.stringify(redactJson(JSON.parse(text))).slice(0, max);
  } catch {
    return redactText(text).slice(0, max);
  }
}

/** Redact a HAR log in place: headers, cookies, query values, post data, response text. */
export function redactHar(har: any) {
  for (const e of har?.log?.entries ?? []) {
    for (const part of [e.request, e.response]) {
      if (!part) continue;
      part.headers = redactHeaders(part.headers ?? []);
      part.cookies = (part.cookies ?? []).map((c: any) => ({name: c.name, value: '[REDACTED]'}));
    }
    if (e.request?.queryString) e.request.queryString = e.request.queryString.map((q: any) => ({name: q.name, value: SENSITIVE_KEY.test(q.name) ? '[REDACTED]' : redactText(q.value)}));
    if (e.request?.url) e.request.url = redactUrl(e.request.url);
    if (e.request?.postData) e.request.postData = {mimeType: e.request.postData.mimeType, text: redactBody(e.request.postData.text ?? '', 4000)};
    if (e.response?.content?.text) e.response.content.text = redactBody(e.response.content.text, 4000);
  }
  return har;
}

export function redactUrl(url: string) {
  try {
    const u = new URL(url);
    if (u.username) u.username = 'REDACTED';
    if (u.password) u.password = 'REDACTED';
    for (const [k, v] of [...u.searchParams.entries()]) {
      if (SENSITIVE_KEY.test(k)) u.searchParams.set(k, '[REDACTED]');
      else u.searchParams.set(k, redactText(v));
    }
    if (u.hash) {
      const frag = u.hash.slice(1);
      if (SENSITIVE_KEY.test(frag) || /(?:access_token|id_token|token|code|secret)=/i.test(frag)) {
        u.hash = '#[REDACTED]';
      } else {
        u.hash = '#' + redactText(frag);
      }
    }
    return redactText(u.toString());
  } catch {
    return redactText(url);
  }
}

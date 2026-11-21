/** Redaction applied before anything is persisted as evidence or sent to a model. */
const SENSITIVE_KEY = /pass(word)?|token|secret|access|refresh|otp|pin|authorization|cookie|session|api[_-]?key|private|email|phone|mobile/i;
const SENSITIVE_HEADER = /^(authorization|cookie|set-cookie|proxy-authorization|x-csrf.*|x-xsrf.*|.*token.*|.*secret.*|.*api[-_]?key.*)$/i;

export function redactText(s: string): string {
  return s
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED-JWT]')
    .replace(/\bsk-(?:or-v1-)?[a-zA-Z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED-GOOGLE-KEY]')
    .replace(/\bAQ\.[0-9A-Za-z_-]{30,}/g, '[REDACTED-GOOGLE-KEY]')
    .replace(/((?:Bearer|Token|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED-EMAIL]')
    // Phone numbers, but not ISO dates/times ("2026-11-21 03:50:32" in log lines is evidence, not PII).
    .replace(/(?<![\w/.:-])\+?\d[\d -]{8,14}\d(?![\w/.:-])/g, m => (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2})?$/.test(m) ? m : '[REDACTED-PHONE]'));
}

export function redactHeaders(headers: Record<string, string> | {name: string; value: string}[]) {
  if (Array.isArray(headers)) return headers.map(h => ({name: h.name, value: SENSITIVE_HEADER.test(h.name) ? '[REDACTED]' : redactText(h.value)}));
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, SENSITIVE_HEADER.test(k) ? '[REDACTED]' : redactText(String(v))]));
}

export function redactJson(value: unknown, depth = 0): unknown {
  if (depth > 12) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.slice(0, 50).map(v => redactJson(v, depth + 1));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SENSITIVE_KEY.test(k) && v !== null && typeof v !== 'object' ? '[REDACTED]' : redactJson(v, depth + 1)]));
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
    for (const [k] of u.searchParams) if (SENSITIVE_KEY.test(k)) u.searchParams.set(k, '[REDACTED]');
    return u.toString();
  } catch {
    return redactText(url);
  }
}

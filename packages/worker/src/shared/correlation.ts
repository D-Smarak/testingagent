import crypto from 'node:crypto';

export const RUN_HEADER = 'X-TestingAgent-Run';
/** W3C trace context for one job; span ids vary per request. */
export function traceparent(jobId: string) {
  const trace = crypto.createHash('sha256').update(jobId).digest('hex').slice(0, 32);
  return `00-${trace}-${crypto.randomBytes(8).toString('hex')}-01`;
}
export function correlationHeaders(jobId: string): Record<string, string> {
  return {[RUN_HEADER]: jobId, traceparent: traceparent(jobId)};
}
/** Turn concrete paths into templates: /users/42/ → /users/{id}/ */
export function pathTemplate(path: string) {
  return path
    .split('?')[0]
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/{id}')
    .replace(/\/\d+(?=\/|$)/g, '/{id}');
}

import fs from 'node:fs';
import path from 'node:path';
import {cliAuthFile, secretDir} from './paths.ts';

export const server = (process.env.TESTINGAGENT_SERVER || 'http://127.0.0.1:18401').replace(/\/+$/, '');

export function adminToken() {
  const provided = process.env.TESTINGAGENT_ADMIN_TOKEN?.trim();
  if (provided) return provided;
  for (const file of [cliAuthFile(), path.join(secretDir, 'runtime.json')]) {
    let input: string;
    try {
      input = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    try {
      const token = JSON.parse(input)?.adminToken;
      if (typeof token === 'string' && token.trim()) return token.trim();
    } catch {}
    throw Error('CLI credential file must contain an adminToken');
  }
  throw Error('Set TESTINGAGENT_ADMIN_TOKEN or configure ~/.config/testingagent/cli-auth.json');
}

export async function adminApi(url: string, body?: unknown, method?: string, timeoutMs = 20000) {
  const r = await fetch(server + '/api/v1' + url, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: {Authorization: 'Bearer ' + adminToken(), ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const result: any = await r.json();
  if (!r.ok) throw Error(result.error || 'API ' + r.status);
  return result;
}

export const show = (value: unknown) => console.log(JSON.stringify(value, null, 2));

export async function waitReady() {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(server + '/health', {signal: AbortSignal.timeout(1000)})).ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  throw Error('Coordinator not ready; inspect .state/logs/coordinator.log');
}

export type StreamFrame = {id?: string; event: string; data: any};

/** Read the coordinator SSE stream (`/api/v1/events/stream`) until `signal` aborts; frames are delivered in order. */
export async function streamEvents(query: string, onFrame: (f: StreamFrame) => void | boolean, signal: AbortSignal) {
  const r = await fetch(server + '/api/v1/events/stream' + (query ? '?' + query : ''), {headers: {Authorization: 'Bearer ' + adminToken()}, signal});
  if (!r.ok || !r.body) throw Error('Event stream unavailable: HTTP ' + r.status);
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const {value, done} = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, {stream: true});
    let i;
    while ((i = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, i);
      buffer = buffer.slice(i + 2);
      const frame: any = {};
      for (const line of raw.split('\n')) {
        const m = /^(id|event|data): (.*)$/.exec(line);
        if (m) frame[m[1]] = m[1] === 'data' ? JSON.parse(m[2]) : m[2];
      }
      if (frame.event && onFrame(frame) === true) return;
    }
  }
}

/**
 * Wait for a job to finish. M9: event-driven over SSE (status changes arrive in milliseconds) with a 15 s safety
 * re-read; if the stream is unavailable (older coordinator) it falls back to the M8 1 s poll.
 */
export async function waitJob(id: string, opts: {onStep?: (step: any) => void; limitMs?: number} = {}) {
  const deadline = Date.now() + (opts.limitMs ?? 900_000);
  const finished = (job: any) => !['queued', 'running'].includes(job.status);
  const report = (job: any) => {
    show(job);
    if (job.status !== 'passed') process.exitCode = 1;
    return job;
  };
  let job = await adminApi('/jobs/' + id);
  if (finished(job)) return report(job);
  const abort = new AbortController();
  let streamed = true;
  const stream = streamEvents(`jobId=${id}&types=job.updated,job.step`, frame => {
    if (frame.event === 'job.step') opts.onStep?.(frame.data?.data);
    if ((frame.event === 'job.updated' && !['queued', 'running'].includes(frame.data?.status)) || frame.event === 'bus.reset') abort.abort();
  }, abort.signal).catch(() => {
    if (!abort.signal.aborted) streamed = false;
  });
  try {
    while (Date.now() < deadline) {
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, streamed ? 15_000 : 1000);
        abort.signal.addEventListener('abort', () => {
          clearTimeout(t);
          resolve();
        }, {once: true});
      });
      job = await adminApi('/jobs/' + id);
      if (finished(job)) return report(job);
      if (abort.signal.aborted) {
        // A bus reset or terminal frame raced the read: reopen the stream and keep waiting.
        return await waitJob(id, {...opts, limitMs: deadline - Date.now()});
      }
    }
  } finally {
    abort.abort();
    await stream;
  }
  throw Error('Run still active after CLI wait limit; inspect its durable status');
}

export async function projectByName(name: string) {
  const p = (await adminApi('/projects')).find((p: any) => p.name === name || p.id === name);
  if (!p) throw Error('Unknown project ' + name);
  return p;
}

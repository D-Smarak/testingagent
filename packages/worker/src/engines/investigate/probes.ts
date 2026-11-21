import {Agent, WebSocket} from 'undici';
import {setTimeout as delay} from 'node:timers/promises';
import type {InvestigationObservation, InvestigationProbe} from '../../../../contracts/src/index.ts';
import {TargetClient} from '../../shared/http-client.ts';
import {correlationHeaders} from '../../shared/correlation.ts';
import {tokens} from '../api/common.ts';
import type {LeaseGuard} from '../../lease.ts';

export type Metric = Extract<InvestigationObservation, {kind: 'metric'}>;
export const metric = (id: string, label: string, value: number, unit: Metric['unit']): Metric => ({id, kind: 'metric', label, value, unit});

export function evaluateOffline(probe: Extract<InvestigationProbe, {kind: 'offline'}>) {
  return probe.cases.map(test => {
    if (test.kind === 'basis-points') {
      const value = Math.floor((test.baseMinor * test.basisPoints + 5000) / 10000);
      return {...test, value, matches: value === test.expectedMinor};
    }
    const positions = test.observed.map(status => test.order.indexOf(status));
    if (new Set(test.order).size !== test.order.length || positions.includes(-1)) throw Error('Fixture contains an ambiguous or unknown status');
    const value = positions.slice(1).filter((position, index) => position < positions[index]).length;
    return {...test, value, matches: value === test.expectedRegressions};
  });
}

export function percentile(values: number[], p: number) {
  if (!values.length) throw Error('No observations to calculate percentile');
  const sorted = values.toSorted((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  return Math.round((sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower)) * 10) / 10;
}

export async function probeHttp(probe: Extract<InvestigationProbe, {kind: 'http'}>, client: TargetClient, token: string | undefined, signal?: AbortSignal) {
  const raw: {status: number; headerMs: number; ms: number; decodedBytes: number; truncated: boolean; records?: number}[] = [];
  let mediaValue: string | undefined;
  const expected = (status: number) => probe.expectedStatuses?.includes(status) ?? (status >= 200 && status < 300);
  for (let i = 0; i < probe.samples; i++) {
    signal?.throwIfAborted();
    try {
      const response = await client.request(probe.method, probe.path, {token, timeoutMs: 10_000, maxResponseBytes: 2 * 1024 * 1024});
      const rows = probe.arrayAt ? probe.arrayAt.split('.').reduce((value, key) => value && Object.hasOwn(value, key) ? value[key] : undefined, response.json) : response.json;
      if (!mediaValue && probe.media && expected(response.status) && Array.isArray(rows)) {
        const url = rows.slice(0, 20).find(row => row && Object.hasOwn(row, probe.media!.field) && typeof row[probe.media!.field] === 'string' && row[probe.media!.field])?.[probe.media.field];
        if (url) mediaValue = url;
      }
      raw.push({status: response.status, headerMs: response.headerMs, ms: response.ms, decodedBytes: response.bytes, truncated: response.truncated,
        ...(Array.isArray(rows) ? {records: rows.length} : {})});
    } catch (error) {
      signal?.throwIfAborted();
      return {raw, reason: error instanceof Error && error.name === 'TimeoutError' ? 'HTTP request timed out' : 'HTTP request did not complete'};
    }
  }
  const unexpected = raw.some(r => !expected(r.status) || r.truncated);
  if (!probe.media || unexpected) return {raw, reason: unexpected ? 'Some HTTP samples were unsuccessful or truncated' : undefined};
  if (!mediaValue) return {raw, reason: 'No media URL in the reviewed field of the sampled records'};
  try {
    const url = new URL(mediaValue, client.origin);
    if (url.origin !== client.origin || url.search || url.hash || url.username || url.password ||
        !probe.media.pathPrefixes.some(prefix => url.pathname.startsWith(prefix)))
      return {raw, reason: 'Media URL required an unapproved origin, signed query, or path outside the reviewed prefixes'};
    const response = await client.request('GET', url.pathname, {
      headers: {range: 'bytes=0-65535'}, timeoutMs: 10_000, maxResponseBytes: 128 * 1024,
    });
    const media = {status: response.status, headerMs: response.headerMs, ms: response.ms, decodedBytes: response.bytes, truncated: response.truncated};
    return {raw, media, reason: response.status !== 206 || response.truncated ? 'Local media did not return the bounded partial response' : undefined};
  } catch {
    signal?.throwIfAborted();
    return {raw, reason: 'Local media request did not complete'};
  }
}

type SocketTrial = {openedMs: number | null; heldMs: number; frames: number; closeCode: number | null; outcome: 'held' | 'closed' | 'error' | 'timeout' | 'aborted'};
export function socketTrial(url: URL, dispatcher: Agent, headers: Record<string, string>, holdMs: number, signal?: AbortSignal, timeoutMs = 10_000): Promise<SocketTrial> {
  signal?.throwIfAborted();
  return new Promise(resolve => {
    const started = performance.now();
    const ws = new WebSocket(url, {dispatcher, headers});
    let opened: number | null = null;
    let frames = 0;
    let holdTimer: NodeJS.Timeout | undefined;
    let settled = false;
    const connectTimer = setTimeout(() => done('timeout'), timeoutMs);
    const onAbort = () => done('aborted');
    function done(outcome: SocketTrial['outcome'], closeCode: number | null = null) {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(holdTimer);
      signal?.removeEventListener('abort', onAbort);
      try { ws.close(); } catch {}
      resolve({openedMs: opened === null ? null : Math.round(opened - started), heldMs: opened === null ? 0 : Math.round(performance.now() - opened), frames, closeCode, outcome});
    }
    ws.addEventListener('open', () => {
      opened = performance.now();
      clearTimeout(connectTimer);
      holdTimer = setTimeout(() => done('held'), holdMs);
    }, {once: true});
    ws.addEventListener('message', () => { frames++; });
    ws.addEventListener('error', () => done('error'), {once: true});
    ws.addEventListener('close', event => done('closed', event.code), {once: true});
    signal?.addEventListener('abort', onAbort, {once: true});
  });
}

export async function probeWebsocket(probe: Extract<InvestigationProbe, {kind: 'websocket'}>, job: any, origin: string, client: TargetClient, signal?: AbortSignal, guard?: LeaseGuard) {
  const dispatcher = new Agent({connect: {rejectUnauthorized: job.environment.config.tls?.allowSelfSigned !== true}});
  try {
    const roles = probe.roles ?? ['anonymous'];
    const auth = probe.roles ? (await tokens(job, client, [...probe.roles])).tokens : {};
    if (probe.roles?.some(role => !auth[role] || auth[role].startsWith('identity:')))
      return {raw: [], reason: 'Both synthetic bearer credentials are required for the authenticated handshake'};
    const raw = await Promise.all(roles.map(async role => {
      const url = new URL(probe.path, origin);
      if (url.origin !== origin) throw Error('WebSocket host escaped the local target');
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const headers: Record<string, string> = {...correlationHeaders(job.id)};
      if (auth[role]) headers.authorization = 'Bearer ' + auth[role];
      guard?.assertValid();
      const initial = await socketTrial(url, dispatcher, headers, probe.holdMs, signal, 65_000);
      await delay(250, undefined, {signal});
      guard?.assertValid();
      const reconnect = await socketTrial(url, dispatcher, headers, probe.holdMs, signal, 65_000);
      return {role, initial, reconnect};
    }));
    return {raw, reason: raw.some(r => r.initial.outcome !== 'held' || r.reconnect.outcome !== 'held') ? 'At least one socket did not remain open for its observation window' : undefined};
  } finally {
    await dispatcher.destroy();
  }
}

import {Agent, WebSocket} from 'undici';
import {randomUUID} from 'node:crypto';
import {isLoopbackHost, websocketScenarioInputSchema, websocketScenarioSchema, type WebsocketScenario} from '../../../../contracts/src/index.ts';
import {correlationHeaders} from '../../shared/correlation.ts';
import {logEvidence} from '../../runtime.ts';
import {apiSetup, tokens} from './common.ts';
import type {EngineContext} from '../types.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';

type Frame = {type: string; at: number; trace?: string; messageId?: string; status?: string; nonce?: string};
const scalar = (value: unknown) => typeof value === 'string' && value.length <= 80 ? value : Number.isSafeInteger(value) ? String(value) : undefined;

function peerIdentity(token: string, claim: string) {
  const part = token.split('.')[1];
  if (!part || part.length > 16_000) return undefined;
  try {
    const value = scalar(JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))[claim]);
    return value && /^[A-Za-z0-9_-]{1,80}$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

class Peer {
  readonly socket: WebSocket;
  readonly opened: Promise<number>;
  readonly frames: Frame[] = [];
  readonly listeners = new Set<(frame: Frame) => void>();
  stopped = false;
  closeCode: number | undefined;

  constructor(url: URL, dispatcher: Agent, token: string, runId: string, private readonly scenario: WebsocketScenario, private readonly signal?: AbortSignal) {
    const started = performance.now();
    this.socket = new WebSocket(url, {dispatcher, headers: {...correlationHeaders(runId), authorization: 'Bearer ' + token}});
    this.socket.addEventListener('close', e => { this.closeCode = e.code; this.stopped = true; });
    this.socket.addEventListener('error', () => { this.stopped = true; });
    this.socket.addEventListener('message', event => this.receive(event.data));
    this.opened = this.waitFor<number>('socket handshake', done => {
      this.socket.addEventListener('open', () => done(Math.round(performance.now() - started)), {once: true});
    });
  }

  private receive(data: unknown) {
    if (this.frames.length >= 128 || typeof data !== 'string' || data.length > 32768) return;
    try {
      const value = JSON.parse(data);
      if (!value || typeof value !== 'object') return;
      const type = scalar(value.type);
      const {acknowledgement, message, delivered, messageId, status} = this.scenario.receive;
      if (type !== acknowledgement && type !== message && type !== delivered && type !== this.scenario.heartbeat.response) return;
      const frame: Frame = {type, at: performance.now(), trace: scalar(value[this.scenario.send.trace]),
        messageId: scalar(value[messageId]), status: scalar(value[status]), nonce: scalar(value[this.scenario.heartbeat.nonce])};
      this.frames.push(frame);
      for (const listener of this.listeners) listener(frame);
    } catch {
      // Malformed or unrelated frames do not count as progress.
    }
  }

  private waitFor<T>(label: string, start: (done: (value: T) => void) => (() => void) | void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.stopped || this.signal?.aborted) return reject(Error(label + ' interrupted'));
      const cleanup = () => {
        clearTimeout(timer);
        this.socket.removeEventListener('error', fail);
        this.socket.removeEventListener('close', fail);
        this.signal?.removeEventListener('abort', fail);
        unsubscribe?.();
      };
      const fail = () => { cleanup(); reject(Error(label + ' interrupted')); };
      const timer = setTimeout(() => { cleanup(); reject(Error(label + ' timed out')); }, this.scenario.timeoutMs);
      this.socket.addEventListener('error', fail, {once: true});
      this.socket.addEventListener('close', fail, {once: true});
      this.signal?.addEventListener('abort', fail, {once: true});
      const unsubscribe = start(value => { cleanup(); resolve(value); });
    });
  }

  wait(label: string, matches: (event: Frame) => boolean) {
    const existing = this.frames.find(matches);
    if (existing) return Promise.resolve(existing);
    return this.waitFor<Frame>(label, done => {
      const listener = (event: Frame) => { if (matches(event)) done(event); };
      this.listeners.add(listener);
      return () => { this.listeners.delete(listener); };
    });
  }

  send(message: Record<string, unknown>) {
    this.signal?.throwIfAborted();
    if (this.socket.readyState !== WebSocket.OPEN) throw Error('Socket closed before the scenario action');
    this.socket.send(JSON.stringify(message));
  }

  close() {
    try { this.socket.close(1000); } catch {}
  }
}

async function roundTrip(peer: Peer, scenario: WebsocketScenario, assertLease: () => void) {
  assertLease();
  const {request, response, nonce: key} = scenario.heartbeat;
  const nonce = randomUUID();
  const started = performance.now();
  peer.send({type: request, [key]: nonce});
  const event = await peer.wait('application heartbeat', frame => frame.type === response && frame.nonce === nonce);
  return Math.round(event.at - started);
}

export async function wsScenario(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {env, target, client, dir} = apiSetup(job, signal, ctx);
  const input = websocketScenarioInputSchema.parse(job.input);
  const scenario = websocketScenarioSchema.parse(target.websocketScenarios?.find((s: WebsocketScenario) => s.id === input.scenario));
  const origin = new URL(env.config.origin);
  const peers: Peer[] = [];
  const report: {scenario: string; correlationId: string; stats: Record<string, number>; trace: {peer: string; type: string; ms: number; status?: string}[]; boundary?: string} = {
    scenario: scenario.id, correlationId: job.id, stats: {}, trace: [],
  };
  let dispatcher: Agent | undefined;
  let sender: Peer | undefined, recipient: Peer | undefined;
  let messageStarted: number | undefined;
  let messageId: string | undefined;
  const assertLease = () => { signal?.throwIfAborted(); ctx.guard?.assertValid(); };
  try {
    if (!isLoopbackKind(env.kind) || !client.mutatingAllowed || !isLoopbackHost(origin.hostname) || origin.username || origin.password)
      throw Error('Scenario requires loopback and local mutation policy');
    const url = new URL(scenario.path, origin);
    if (url.origin !== origin.origin) throw Error('Socket origin is outside the approved target');
    url.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
    if (!env.config.accounts?.userA || !env.config.accounts?.userB || env.config.accounts.userA === env.config.accounts.userB)
      throw Error('Two distinct synthetic account references are required');
    const {tokens: credentials} = await tokens(job, client, ['userA', 'userB']);
    const senderId = credentials.userA && peerIdentity(credentials.userA, scenario.identityClaim);
    const recipientId = credentials.userB && peerIdentity(credentials.userB, scenario.identityClaim);
    if (!senderId || !recipientId || senderId === recipientId) throw Error('Distinct synthetic bearer identities were unavailable');
    dispatcher = new Agent({connect: {rejectUnauthorized: env.config.tls?.allowSelfSigned !== true}});
    const connect = (role: 'userA' | 'userB') => {
      assertLease();
      const socket = new Peer(url, dispatcher!, credentials[role], job.id, scenario, signal);
      peers.push(socket);
      return socket;
    };
    sender = connect('userA');
    recipient = connect('userB');
    [report.stats.senderHandshakeMs, report.stats.recipientHandshakeMs] = await Promise.all([sender.opened, recipient.opened]);
    [report.stats.senderHeartbeatMs, report.stats.recipientHeartbeatMs] = await Promise.all([roundTrip(sender, scenario, assertLease), roundTrip(recipient, scenario, assertLease)]);
    assertLease();
    const fields = scenario.send, types = scenario.receive;
    messageStarted = performance.now();
    sender.send({type: fields.type, [fields.recipient]: /^\d+$/.test(recipientId) && Number.isSafeInteger(Number(recipientId)) ? Number(recipientId) : recipientId,
      [fields.trace]: job.id, [fields.text]: 'TestingAgent synthetic delivery check'});
    const ack = await sender.wait('sender acknowledgement', f => f.type === types.acknowledgement && f.trace === job.id && !!f.messageId);
    messageId = ack.messageId;
    report.stats.senderAckMs = Math.round(ack.at - messageStarted);
    const received = await recipient.wait('recipient message', f => f.type === types.message && f.trace === job.id && f.messageId === messageId);
    report.stats.recipientMessageMs = Math.round(received.at - messageStarted);
    const delivered = await sender.wait('sender delivery receipt', f => f.type === types.delivered && f.messageId === messageId);
    report.stats.deliveredMs = Math.round(delivered.at - messageStarted);
    recipient.close();
    const reconnected = connect('userB');
    report.stats.reconnectHandshakeMs = await reconnected.opened;
    report.stats.reconnectHeartbeatMs = await roundTrip(reconnected, scenario, assertLease);
  } catch (error) {
    // All thrown labels above are owned by the runner. Network exceptions may contain request headers or URLs.
    const label = error instanceof Error ? error.message : '';
    report.boundary = /^(?:socket handshake|application heartbeat|sender acknowledgement|recipient message|sender delivery receipt) (?:timed out|interrupted)$/.test(label)
      ? label : 'Scenario stopped before the next verified milestone';
  } finally {
    if (messageStarted !== undefined) {
      const start = messageStarted;
      report.trace = ([['sender', sender], ['recipient', recipient]] as const).flatMap(([role, socket]) =>
        (socket?.frames ?? []).filter(frame => frame.at >= start && (frame.trace === job.id || (messageId && frame.messageId === messageId)))
          .map(frame => ({peer: role, type: frame.type, ms: Math.round(frame.at - start),
            ...(/^(sent|delivered|read|seen)$/.test(frame.status ?? '') ? {status: frame.status} : {})})))
        .sort((a, b) => a.ms - b.ms);
    }
    for (const peer of peers) peer.close();
    await dispatcher?.destroy();
    await client.close();
  }
  return {status: report.boundary ? 'blocked' as const : 'passed' as const,
    summary: report.boundary ?? 'Observed synthetic delivery, receipt and reconnection',
    evidence: [await logEvidence(dir, 'ws-scenario.json', JSON.stringify(report, null, 2))],
    details: report, assertions: [],
  };
}

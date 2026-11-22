import net from 'node:net';
import type {DeviceBroker} from './broker.ts';

/**
 * Host side of the in-app TestingAgent Flutter bridge (`ext.testingagent.*` VM service extensions in the
 * SHA-256-pinned debug/profile overlay). The transport is the app's own Dart VM service: it listens on the device
 * loopback, is announced only in the app's own (pid-scoped) log, and requires that launch's auth code. The host
 * reaches it through a single explicit `adb forward` that is removed on close. Identical on phones and AVDs.
 */
const ANNOUNCE = /The Dart VM service is listening on http:\/\/127\.0\.0\.1:(\d{2,5})\/([A-Za-z0-9_=-]{4,64})\/?/g;

/** The newest VM service announcement in the app's log: device port and auth path segment. */
export function parseVmServiceAnnouncement(log: string): {port: number; auth: string} | undefined {
  const last = [...log.matchAll(ANNOUNCE)].at(-1);
  if (!last) return undefined;
  const port = Number(last[1]);
  return port > 0 && port < 65536 ? {port, auth: last[2]} : undefined;
}

export type BridgeNode = {id: number; label: string; hint: string; value?: string; valueLength?: number; identifier: string;
  rect: [number, number, number, number]; textField: boolean; focused: boolean; button: boolean; enabled: boolean; obscured: boolean; tap: boolean};
export type BridgeSnapshot = {route: string | null; devicePixelRatio: number; nodes: BridgeNode[]};
export type EnterTextResult = {entered: boolean; reason?: string; obscured?: boolean; length?: number; accepted?: boolean; value?: string};

export class BridgeUnavailable extends Error {}

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const port = (server.address() as net.AddressInfo).port;
    server.close(() => resolve(port));
  });
});

export class FlutterBridge {
  private ws?: WebSocket;
  private hostPort?: number;
  private isolateId?: string;
  private seq = 0;
  private pending = new Map<string, {resolve: (v: any) => void; reject: (e: Error) => void}>();
  constructor(private readonly broker: DeviceBroker, private readonly signal?: AbortSignal) {}

  /** Connect using the announcement from the app's current process log (caller passes the pid-scoped log text). */
  async connect(appLog: string, timeoutMs = 15000) {
    const announced = parseVmServiceAnnouncement(appLog);
    if (!announced) throw new BridgeUnavailable('The app did not announce a Dart VM service (release build, or the bridge overlay is missing)');
    this.hostPort = await this.broker.forward(announced.port, await freePort());
    const ws = new WebSocket(`ws://127.0.0.1:${this.hostPort}/${announced.auth}/ws`);
    this.ws = ws;
    ws.onmessage = event => {
      let message: any;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      const waiter = typeof message?.id === 'string' ? this.pending.get(message.id) : undefined;
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new BridgeUnavailable(String(message.error.message ?? 'VM service error').slice(0, 200)));
      else waiter.resolve(message.result);
    };
    ws.onclose = () => {
      for (const waiter of this.pending.values()) waiter.reject(new BridgeUnavailable('VM service connection closed'));
      this.pending.clear();
    };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new BridgeUnavailable('VM service connection timed out')), timeoutMs);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new BridgeUnavailable('VM service connection failed')); };
    });
    // The bridge registers its extensions on the main isolate shortly after startup.
    const deadline = Date.now() + timeoutMs;
    while (!this.isolateId) {
      const vm = await this.rpc('getVM', {});
      for (const ref of vm.isolates ?? []) {
        const isolate = await this.rpc('getIsolate', {isolateId: ref.id});
        if ((isolate.extensionRPCs ?? []).includes('ext.testingagent.semantics')) this.isolateId = ref.id;
      }
      if (this.isolateId) break;
      if (Date.now() > deadline) throw new BridgeUnavailable('The TestingAgent bridge extensions are not registered in this build');
      await new Promise(r => setTimeout(r, 500));
      this.signal?.throwIfAborted();
    }
    return this;
  }

  private rpc(method: string, params: Record<string, unknown>, timeoutMs = 20000): Promise<any> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new BridgeUnavailable('VM service is not connected'));
    const id = 'ta' + ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new BridgeUnavailable(method + ' timed out')); }, timeoutMs);
      this.pending.set(id, {resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); }});
      ws.send(JSON.stringify({jsonrpc: '2.0', id, method, params}));
    });
  }

  private async extension(name: 'route' | 'semantics' | 'enterText', params: Record<string, string> = {}) {
    if (!this.isolateId) throw new BridgeUnavailable('Bridge is not connected');
    // Every in-app action is gated like an adb input: the granted app must still be the only resumed app.
    await this.broker.assertForeground();
    return this.rpc('ext.testingagent.' + name, {isolateId: this.isolateId, ...params});
  }

  async route(): Promise<string | null> { return (await this.extension('route')).route ?? null; }
  async semantics(): Promise<BridgeSnapshot> { return this.extension('semantics'); }
  async enterText(text: string): Promise<EnterTextResult> {
    if (!text || text.length > 500) throw Error('Bridge text must be 1–500 characters');
    return this.extension('enterText', {text});
  }

  async close(opts: {removeForward?: boolean} = {}) {
    try { this.ws?.close(); } catch {}
    this.ws = undefined;
    if (this.hostPort && opts.removeForward !== false) {
      const port = this.hostPort;
      this.hostPort = undefined;
      await this.broker.removeForward(port).catch(() => undefined);
    }
  }
}

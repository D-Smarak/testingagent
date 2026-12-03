import net from 'node:net';
import type {DeviceBroker} from './broker.ts';

/**
 * Host side of the in-app TestingAgent Flutter bridge (`ext.testingagent.*` VM service extensions in the
 * SHA-256-pinned debug/profile overlay). The transport is the app's own Dart VM service: it listens on the device
 * loopback, is announced only in the app's own (pid-scoped) log, and requires that launch's auth code. The host
 * reaches it through a single explicit `adb forward` that is removed on close. Identical on phones and AVDs.
 */
const ANNOUNCE = /(?:The Dart VM service is listening on|TA_VM_SERVICE) http:\/\/127\.0\.0\.1:(\d{2,5})\/([A-Za-z0-9_=-]{4,64})\/?/g;

/**
 * What the bridge needs from a device layer: one loopback port forward and the foreground gate. `DeviceBroker`
 * (Android, adb) and `IosBridgeHost` (iOS, usbmux tunnel or simulator loopback) both provide it.
 */
export type BridgeHost = Pick<DeviceBroker, 'forward' | 'removeForward' | 'assertForeground' | 'assertForegroundFresh' | 'invalidateForeground'>;

/** Companion (both platforms): pointer input, back, capture, log/frame rings. */
export type CompanionScreenshot = {ok: boolean; format?: 'png'; width?: number; height?: number; route?: string | null; png?: Buffer; reason?: string};
export type CompanionLogs = {next: number; dropped: number; lines: {seq: number; atMs: number; text: string}[]};
export type CompanionFrames = {next: number; frames: {seq: number; buildUs: number; rasterUs: number; totalUs: number}[]};
export type CompanionInfo = {platform: string; mode: string; devicePixelRatio: number | null; physicalSize: [number, number] | null; locale: string; route: string | null; companion: number};

/** The newest VM service announcement in the app's log: device port and auth path segment. */
export function parseVmServiceAnnouncement(log: string): {port: number; auth: string} | undefined {
  const last = [...log.matchAll(ANNOUNCE)].at(-1);
  if (!last) return undefined;
  const port = Number(last[1]);
  return port > 0 && port < 65536 ? {port, auth: last[2]} : undefined;
}

export type BridgeNode = {id: number; label: string; hint: string; value?: string; valueLength?: number; identifier: string;
  rect: [number, number, number, number]; textField: boolean; focused: boolean; button: boolean; enabled: boolean; obscured: boolean; tap: boolean};
export type BridgeSnapshot = {route: string | null; devicePixelRatio: number; nodes: BridgeNode[];
  /** W10 X0.2: the active go_router match carries an `extra` argument object (a plain `go(route)` cannot rebuild it). Absent on older APKs. */
  routeHasExtra?: boolean};
export type EnterTextResult = {entered: boolean; reason?: string; obscured?: boolean; length?: number; accepted?: boolean; value?: string};
export type BridgeRoutesResult = {count: number; routes: string[]};
export type BridgeNavigateResult = {navigated: boolean; requested: string; route: string | null; error?: string};

export type BridgeUiSpinner = {type: string; rect: [number, number, number, number]};
export type BridgeUiClippedText = {text: string; rect: [number, number, number, number]; overflow: string; didExceedMaxLines: boolean; overflowsViewport: boolean};
export type BridgeUiBrokenImage = {type: string; rect: [number, number, number, number]; width: number; height: number; reason: string};
export type BridgeUiRawErrorText = {text: string; rect: [number, number, number, number]};
export type BridgeUiHealth = {
  route: string | null;
  devicePixelRatio: number;
  viewport: {width: number; height: number};
  nodesVisited: number;
  activeSpinners: {count: number; samples: BridgeUiSpinner[]};
  clippedTexts: {count: number; samples: BridgeUiClippedText[]};
  brokenImages: {count: number; samples: BridgeUiBrokenImage[]};
  rawErrorTexts: {count: number; samples: BridgeUiRawErrorText[]};
  displayOverrides: {textScale: number | null; brightness: 'light' | 'dark' | null};
  /** W10 X0.2: Flutter's error screen (`ErrorWidget`, red in debug, grey in profile/release) is on screen. */
  errorScreen?: boolean;
  errorWidgets?: {count: number; samples: BridgeUiRawErrorText[]};
};
/** M9 batched observation: one RPC instead of route + semantics + uiHealth (+ one foreground dump instead of three). */
export type BridgeStepSnapshot = BridgeSnapshot & {
  viewport: {width: number; height: number};
  uiHealth?: BridgeUiHealth;
  lifecycleResumed: boolean | null;
  timestampMs: number | null;
  /** In-app keyboard state (physical px); undefined on APKs whose stepSnapshot predates it. */
  ime?: {shown: boolean; insetBottom: number; physicalWidth: number; physicalHeight: number};
  /** `batched` = one `ext.testingagent.stepSnapshot`; `fallback` = older APK, separate calls. */
  via: 'batched' | 'fallback';
  rpcCount: number;
};

/** Normalize raw `ext.testingagent.stepSnapshot` JSON (defensive: the app is a target, not a trusted peer). */
export function parseStepSnapshot(raw: any): Omit<BridgeStepSnapshot, 'via' | 'rpcCount'> {
  return {
    route: typeof raw?.route === 'string' ? raw.route : null,
    devicePixelRatio: typeof raw?.devicePixelRatio === 'number' && Number.isFinite(raw.devicePixelRatio) ? raw.devicePixelRatio : 1,
    nodes: Array.isArray(raw?.nodes) ? raw.nodes : [],
    viewport: {width: Math.max(0, Math.round(Number(raw?.viewport?.width) || 0)), height: Math.max(0, Math.round(Number(raw?.viewport?.height) || 0))},
    ...(raw?.uiHealth && typeof raw.uiHealth === 'object' ? {uiHealth: parseUiHealthResult(raw.uiHealth)} : {}),
    ...(typeof raw?.routeHasExtra === 'boolean' ? {routeHasExtra: raw.routeHasExtra} : {}),
    lifecycleResumed: typeof raw?.lifecycleResumed === 'boolean' ? raw.lifecycleResumed : null,
    timestampMs: typeof raw?.timestampMs === 'number' ? raw.timestampMs : null,
    ...(raw?.ime && typeof raw.ime === 'object' && typeof raw.ime.shown === 'boolean' ? {ime: {
      shown: raw.ime.shown, insetBottom: Math.max(0, Math.round(Number(raw.ime.insetBottom) || 0)),
      physicalWidth: Math.max(0, Math.round(Number(raw.ime.physicalWidth) || 0)), physicalHeight: Math.max(0, Math.round(Number(raw.ime.physicalHeight) || 0)),
    }} : {}),
  };
}

/**
 * Keyboard state from a stepSnapshot in the same shape as `keyboardState()` (diagnostics.ts): the IME frame is the
 * bottom inset band of the app's own view. Undefined when the APK does not report it (callers fall back to dumpsys).
 */
export function imeFromSnapshot(snap: Pick<BridgeStepSnapshot, 'ime'> | undefined): {shown: boolean; frame?: {left: number; top: number; right: number; bottom: number}} | undefined {
  const ime = snap?.ime;
  if (!ime) return undefined;
  if (!ime.shown || !ime.insetBottom || !ime.physicalHeight) return {shown: ime.shown && ime.insetBottom > 0};
  return {shown: true, frame: {left: 0, top: ime.physicalHeight - ime.insetBottom, right: ime.physicalWidth, bottom: ime.physicalHeight}};
}

/** Extensions that only read the app's own state; every other extension is treated as mutating. */
const READ_ONLY_EXTENSIONS = new Set(['route', 'semantics', 'uiHealth', 'routes', 'stepSnapshot', 'screenshot', 'logs', 'frames', 'info']);
type BridgeExtension = 'route' | 'semantics' | 'enterText' | 'routes' | 'navigate' | 'uiHealth' | 'setDisplayOverrides' | 'stepSnapshot' |
  'tap' | 'swipe' | 'back' | 'screenshot' | 'logs' | 'frames' | 'info';

export type DisplayOverridesResult = {
  applied: boolean;
  route: string | null;
  textScale: number | null;
  brightness: 'light' | 'dark' | null;
};

/** Clamp requested Flutter text scale to the bridge's safe bounds (0.85..2.0). */
export function clampTextScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1.0;
  return Math.min(2.0, Math.max(0.85, Number(scale.toFixed(2))));
}

const toRect4 = (raw: unknown): [number, number, number, number] => {
  if (Array.isArray(raw) && raw.length >= 4 && raw.every(v => typeof v === 'number' && Number.isFinite(v))) {
    return [Math.round(raw[0]), Math.round(raw[1]), Math.round(raw[2]), Math.round(raw[3])];
  }
  return [0, 0, 0, 0];
};

/** Parse raw `ext.testingagent.uiHealth` JSON into a typed `BridgeUiHealth` snapshot. */
export function parseUiHealthResult(raw: any): BridgeUiHealth {
  const spinnersRaw = Array.isArray(raw?.activeSpinners?.samples) ? raw.activeSpinners.samples : [];
  const clippedRaw = Array.isArray(raw?.clippedTexts?.samples) ? raw.clippedTexts.samples : [];
  const imagesRaw = Array.isArray(raw?.brokenImages?.samples) ? raw.brokenImages.samples : [];
  const errorsRaw = Array.isArray(raw?.rawErrorTexts?.samples) ? raw.rawErrorTexts.samples : [];

  const spinners: BridgeUiSpinner[] = spinnersRaw.slice(0, 10).map((s: any) => ({
    type: String(s?.type ?? 'Spinner').slice(0, 80),
    rect: toRect4(s?.rect),
  }));
  const clippedTexts: BridgeUiClippedText[] = clippedRaw.slice(0, 15).map((c: any) => ({
    text: String(c?.text ?? '').slice(0, 120),
    rect: toRect4(c?.rect),
    overflow: String(c?.overflow ?? 'clip').slice(0, 32),
    didExceedMaxLines: Boolean(c?.didExceedMaxLines),
    overflowsViewport: Boolean(c?.overflowsViewport),
  }));
  const brokenImages: BridgeUiBrokenImage[] = imagesRaw.slice(0, 15).map((img: any) => ({
    type: String(img?.type ?? 'RenderImage').slice(0, 80),
    rect: toRect4(img?.rect),
    width: Math.max(0, Math.round(Number(img?.width) || 0)),
    height: Math.max(0, Math.round(Number(img?.height) || 0)),
    reason: String(img?.reason ?? 'null-image').slice(0, 60),
  }));
  const rawErrorTexts: BridgeUiRawErrorText[] = errorsRaw.slice(0, 10).map((e: any) => ({
    text: String(e?.text ?? '').slice(0, 120),
    rect: toRect4(e?.rect),
  }));
  const errorWidgetsRaw = Array.isArray(raw?.errorWidgets?.samples) ? raw.errorWidgets.samples : [];
  const errorWidgetSamples: BridgeUiRawErrorText[] = errorWidgetsRaw.slice(0, 5).map((e: any) => ({
    text: String(e?.text ?? '').slice(0, 120),
    rect: toRect4(e?.rect),
  }));
  const errorWidgetCount = typeof raw?.errorWidgets?.count === 'number' ? raw.errorWidgets.count : errorWidgetSamples.length;
  const rawBright = raw?.displayOverrides?.brightness;
  const brightness = rawBright === 'light' || rawBright === 'dark' ? rawBright : null;
  const rawScale = raw?.displayOverrides?.textScale;
  const textScale = typeof rawScale === 'number' && Number.isFinite(rawScale) ? clampTextScale(rawScale) : null;

  return {
    route: typeof raw?.route === 'string' ? raw.route : null,
    devicePixelRatio: typeof raw?.devicePixelRatio === 'number' && Number.isFinite(raw.devicePixelRatio) ? raw.devicePixelRatio : 1,
    viewport: {
      width: Math.max(0, Math.round(Number(raw?.viewport?.width) || 0)),
      height: Math.max(0, Math.round(Number(raw?.viewport?.height) || 0)),
    },
    nodesVisited: Math.max(0, Math.round(Number(raw?.nodesVisited) || 0)),
    activeSpinners: {count: typeof raw?.activeSpinners?.count === 'number' ? raw.activeSpinners.count : spinners.length, samples: spinners},
    clippedTexts: {count: typeof raw?.clippedTexts?.count === 'number' ? raw.clippedTexts.count : clippedTexts.length, samples: clippedTexts},
    brokenImages: {count: typeof raw?.brokenImages?.count === 'number' ? raw.brokenImages.count : brokenImages.length, samples: brokenImages},
    rawErrorTexts: {count: typeof raw?.rawErrorTexts?.count === 'number' ? raw.rawErrorTexts.count : rawErrorTexts.length, samples: rawErrorTexts},
    displayOverrides: {textScale, brightness},
    errorScreen: raw?.errorScreen === true || errorWidgetCount > 0,
    errorWidgets: {count: errorWidgetCount, samples: errorWidgetSamples},
  };
}

/** Map a bridge health snapshot onto the driver-neutral `DriverObservation.uiHealth` summary. */
export function summarizeUiHealth(h: BridgeUiHealth) {
  return {
    errorScreen: h.errorScreen === true,
    spinners: h.activeSpinners.count,
    clippedText: h.clippedTexts.count,
    brokenImages: h.brokenImages.count,
    rawErrorText: h.rawErrorTexts.samples.map(s => s.text),
  };
}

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
  private registeredExtensions = new Set<string>();
  private seq = 0;
  private pending = new Map<string, {resolve: (v: any) => void; reject: (e: Error) => void}>();
  constructor(private readonly broker: BridgeHost, private readonly signal?: AbortSignal) {}

  /** Connect using the announcement from the app's current process log (caller passes the pid-scoped log text). */
  async connect(appLog: string, timeoutMs = 15000) {
    const announced = parseVmServiceAnnouncement(appLog);
    if (!announced) throw new BridgeUnavailable('The app did not announce a Dart VM service (release build, or the bridge overlay is missing)');
    try {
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
        const cleanup = () => {
          clearTimeout(timer);
          this.signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => { cleanup(); reject(new BridgeUnavailable('VM service connection aborted')); };
        const timer = setTimeout(() => { cleanup(); reject(new BridgeUnavailable('VM service connection timed out')); }, timeoutMs);
        if (this.signal?.aborted) { onAbort(); return; }
        this.signal?.addEventListener('abort', onAbort, {once: true});
        ws.onopen = () => { cleanup(); resolve(); };
        ws.onerror = () => { cleanup(); reject(new BridgeUnavailable('VM service connection failed')); };
        const prevClose = ws.onclose;
        ws.onclose = ev => {
          cleanup();
          reject(new BridgeUnavailable('VM service closed during handshake'));
          if (typeof prevClose === 'function') prevClose.call(ws, ev);
        };
      });
      // Restore normal post-handshake close handler.
      ws.onclose = () => {
        for (const waiter of this.pending.values()) waiter.reject(new BridgeUnavailable('VM service connection closed'));
        this.pending.clear();
      };
      // The bridge registers its extensions on the main isolate shortly after startup.
      const deadline = Date.now() + timeoutMs;
      while (!this.isolateId) {
        this.signal?.throwIfAborted();
        const vm = await this.rpc('getVM', {});
        for (const ref of vm.isolates ?? []) {
          try {
            const isolate = await this.rpc('getIsolate', {isolateId: ref.id});
            const exts: string[] = Array.isArray(isolate.extensionRPCs) ? isolate.extensionRPCs : [];
            if (exts.includes('ext.testingagent.semantics')) {
              this.isolateId = ref.id;
              this.registeredExtensions = new Set(exts);
              break;
            }
          } catch {
            // Short-lived worker isolate may exit between getVM and getIsolate; ignore and check remaining isolates.
          }
        }
        if (this.isolateId) break;
        if (Date.now() > deadline) throw new BridgeUnavailable('The TestingAgent bridge extensions are not registered in this build');
        await new Promise(r => setTimeout(r, 500));
        this.signal?.throwIfAborted();
      }
      return this;
    } catch (e) {
      await this.close().catch(() => undefined);
      throw e;
    }
  }

  private rpc(method: string, params: Record<string, unknown>, timeoutMs = 20000): Promise<any> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new BridgeUnavailable('VM service is not connected'));
    if (this.signal?.aborted) return Promise.reject(new BridgeUnavailable(method + ' aborted'));
    const id = 'ta' + ++this.seq;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        reject(new BridgeUnavailable(method + ' aborted'));
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        reject(new BridgeUnavailable(method + ' timed out'));
      }, timeoutMs);
      this.signal?.addEventListener('abort', onAbort, {once: true});
      this.pending.set(id, {
        resolve: v => { cleanup(); resolve(v); },
        reject: e => { cleanup(); reject(e); },
      });
      ws.send(JSON.stringify({jsonrpc: '2.0', id, method, params}));
    });
  }

  /** M9: TTL for reusing a foreground verification on read-only extensions (0 disables reuse, i.e. M8 behavior). */
  observeForegroundTtlMs = 750;
  /** RPC counter for the protocol benchmark. */
  rpcCalls = 0;

  private async extension(name: BridgeExtension, params: Record<string, string> = {}) {
    if (!this.isolateId) throw new BridgeUnavailable('Bridge is not connected');
    // Every in-app action is gated like an adb input: the granted app must still be the only resumed app. Mutating
    // extensions always re-verify; read-only ones may reuse a verification younger than the TTL with no mutation since.
    if (READ_ONLY_EXTENSIONS.has(name) && this.observeForegroundTtlMs > 0) await this.broker.assertForegroundFresh(this.observeForegroundTtlMs);
    else await this.broker.assertForeground();
    this.rpcCalls++;
    return this.rpc('ext.testingagent.' + name, {isolateId: this.isolateId, ...params});
  }

  /**
   * M9 one-round-trip observation. Older APKs without `ext.testingagent.stepSnapshot` get the same shape from separate
   * `semantics` (+ `uiHealth`) calls. A snapshot reporting `lifecycleResumed: false` invalidates the cached foreground
   * verification and re-checks with `dumpsys` before the result is used (fail closed: throws `policyBlocked`).
   */
  async stepSnapshot(opts: {uiHealth?: boolean} = {}): Promise<BridgeStepSnapshot> {
    const before = this.rpcCalls;
    if (this.hasExtension('stepSnapshot')) {
      const parsed = parseStepSnapshot(await this.extension('stepSnapshot', opts.uiHealth ? {uiHealth: 'true'} : {}));
      if (parsed.lifecycleResumed === false) {
        this.broker.invalidateForeground();
        await this.broker.assertForeground();
      }
      return {...parsed, via: 'batched', rpcCount: this.rpcCalls - before};
    }
    const snap = await this.semantics();
    const health = opts.uiHealth ? await this.uiHealth() : undefined;
    return {
      ...snap,
      viewport: health?.viewport ?? {width: 0, height: 0},
      ...(health ? {uiHealth: health} : {}),
      lifecycleResumed: null,
      timestampMs: null,
      via: 'fallback',
      rpcCount: this.rpcCalls - before,
    };
  }

  /** True while the VM-service socket is open and the bridge isolate is known (no RPC, no device call). */
  connected(): boolean {
    return !!this.isolateId && this.ws?.readyState === WebSocket.OPEN;
  }

  hasExtension(name: string): boolean {
    return this.registeredExtensions.has(`ext.testingagent.${name}`);
  }

  async route(): Promise<string | null> { return (await this.extension('route')).route ?? null; }
  async semantics(): Promise<BridgeSnapshot> { return this.extension('semantics'); }
  async enterText(text: string): Promise<EnterTextResult> {
    if (!text || text.length > 500) throw Error('Bridge text must be 1–500 characters');
    return this.extension('enterText', {text});
  }
  async routes(): Promise<BridgeRoutesResult> {
    const res = await this.extension('routes');
    const routes = Array.isArray(res?.routes) ? res.routes.filter((r: unknown): r is string => typeof r === 'string') : [];
    return {count: typeof res?.count === 'number' ? res.count : routes.length, routes};
  }
  async navigate(location: string, mode: 'go' | 'push' = 'go'): Promise<BridgeNavigateResult> {
    if (!location || !location.startsWith('/') || location.length > 240) {
      throw Error('Bridge navigate location must start with / (max 240 chars)');
    }
    const res = await this.extension('navigate', {location, mode});
    return {
      navigated: Boolean(res?.navigated),
      requested: typeof res?.requested === 'string' ? res.requested : location,
      route: typeof res?.route === 'string' ? res.route : null,
      ...(typeof res?.error === 'string' ? {error: res.error} : {}),
    };
  }

  /** Capture in-app render-tree health (spinners, clipped texts, broken images, raw error strings). Returns undefined on older APKs. */
  async uiHealth(): Promise<BridgeUiHealth | undefined> {
    if (this.registeredExtensions.size > 0 && !this.hasExtension('uiHealth')) return undefined;
    try {
      const res = await this.extension('uiHealth');
      return parseUiHealthResult(res);
    } catch {
      return undefined;
    }
  }

  /** Apply app-scoped MediaQuery textScale/brightness overrides inside Flutter without modifying Android device settings. */
  async setDisplayOverrides(opts: {textScale?: number | null; brightness?: 'light' | 'dark' | 'system' | null}): Promise<DisplayOverridesResult | undefined> {
    if (this.registeredExtensions.size > 0 && !this.hasExtension('setDisplayOverrides')) return undefined;
    const params: Record<string, string> = {};
    if ('textScale' in opts) {
      params.textScale = opts.textScale === null || opts.textScale === undefined ? 'reset' : String(clampTextScale(opts.textScale));
    }
    if ('brightness' in opts) {
      params.brightness = opts.brightness === null || opts.brightness === undefined ? 'system' : opts.brightness;
    }
    try {
      const res = await this.extension('setDisplayOverrides', params);
      const rawBright = res?.brightness;
      return {
        applied: Boolean(res?.applied),
        route: typeof res?.route === 'string' ? res.route : null,
        textScale: typeof res?.textScale === 'number' && Number.isFinite(res.textScale) ? clampTextScale(res.textScale) : null,
        brightness: rawBright === 'light' || rawBright === 'dark' ? rawBright : null,
      };
    } catch {
      return undefined;
    }
  }

  /** True when this build carries the companion extensions (input, capture, logs, frames). */
  get hasCompanion(): boolean { return this.hasExtension('tap') && this.hasExtension('screenshot'); }

  /** Tap at physical-pixel coordinates (the same space as stepSnapshot rects); holdMs ≥ 500 is a long-press. */
  async tap(x: number, y: number, holdMs = 70): Promise<{ok: boolean; route?: string | null}> {
    return this.extension('tap', {x: String(Math.round(x)), y: String(Math.round(y)), holdMs: String(Math.round(holdMs))});
  }

  /** Pointer path in physical px: [[x, y, dtMs], ...]; real timestamps so flings and velocity work. */
  async swipe(points: [number, number, number][]): Promise<{ok: boolean; route?: string | null}> {
    return this.extension('swipe', {points: JSON.stringify(points.map(p => [Math.round(p[0]), Math.round(p[1]), Math.round(p[2])]))});
  }

  /** In-app back (router popRoute: dialogs, sheets, pushed pages). */
  async back(): Promise<{ok: boolean; popped: boolean; route: string | null}> { return this.extension('back'); }

  async screenshot(scale = 0.5): Promise<CompanionScreenshot> {
    const raw = await this.extension('screenshot', {scale: String(scale)});
    if (!raw?.ok || typeof raw.base64 !== 'string') return {ok: false, reason: String(raw?.reason ?? 'unavailable')};
    return {ok: true, format: 'png', width: Number(raw.width) || 0, height: Number(raw.height) || 0, route: typeof raw.route === 'string' ? raw.route : null, png: Buffer.from(raw.base64, 'base64')};
  }

  async logs(since = 0): Promise<CompanionLogs> {
    const raw = await this.extension('logs', {since: String(since)});
    const lines = (Array.isArray(raw?.lines) ? raw.lines : []).map((l: string) => {
      const [seq, at, ...rest] = String(l).split('\t');
      return {seq: Number(seq) || 0, atMs: Number(at) || 0, text: rest.join('\t')};
    });
    return {next: Number(raw?.next) || since, dropped: Number(raw?.dropped) || 0, lines};
  }

  async frames(since = 0): Promise<CompanionFrames> {
    const raw = await this.extension('frames', {since: String(since)});
    const frames = (Array.isArray(raw?.frames) ? raw.frames : []).map((f: number[]) => ({seq: f[0], buildUs: f[1], rasterUs: f[2], totalUs: f[3]}));
    return {next: Number(raw?.next) || since, frames};
  }

  async info(): Promise<CompanionInfo> { return this.extension('info'); }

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

import net from 'node:net';
import {redactText} from '../shared/redact.ts';

/**
 * M9 experimental ADB transport (arm B of `scripts/phase-a/m9-protocol-bench.ts`): a zero-dependency client for the
 * local ADB server's smart-socket protocol on `127.0.0.1:5037`. It removes the per-command `process-supervisor.py` +
 * `adb` CLI spawn. Only `DeviceBroker.adb()` may call it (arch-guard `adb-socket-chokepoint`), after the same allowlist,
 * lease and foreground checks as the CLI path; it never starts or kills the ADB server and never opens a non-loopback socket.
 *
 * Protocol: `<hex4 length><request>` → `OKAY` | `FAIL<hex4><message>`. `host:transport:<serial>` binds the connection to
 * one device, then `shell,v2,raw:<cmd>` streams packets `[id:u8][len:u32le][payload]` (1 stdout, 2 stderr, 3 exit code).
 * Devices without shell v2 (Android < 7) fall back to legacy `shell:<cmd>` (exit code unknown ⇒ 0 when the stream ends).
 */
export const ADB_SERVER = {host: '127.0.0.1', port: Number(process.env.ANDROID_ADB_SERVER_PORT || 5037)};
const MAX_OUTPUT = 4_000_000;

export class AdbSocketError extends Error {
  /** true when the transport itself failed (no server, reset, protocol violation) — the caller may fall back to the CLI. */
  adbTransportError: boolean;
  constructor(message: string, transport: boolean) {
    super(message);
    this.adbTransportError = transport;
  }
}

export const encodeRequest = (request: string) => {
  const body = Buffer.from(request, 'utf8');
  if (body.length > 0xffff) throw new AdbSocketError('ADB request too long', false);
  return Buffer.concat([Buffer.from(body.length.toString(16).padStart(4, '0'), 'ascii'), body]);
};

/** Same argv join as the `adb` CLI (`adb shell a b c` sends `a b c`), so allowlisted arguments reach the device unchanged. */
export const shellCommand = (args: string[]) => args.join(' ');

/** Parse shell v2 packets from `buffer`; returns the parsed packets and any trailing incomplete bytes. */
export function parseShellV2(buffer: Buffer): {packets: {id: number; data: Buffer}[]; rest: Buffer} {
  const packets: {id: number; data: Buffer}[] = [];
  let offset = 0;
  while (buffer.length - offset >= 5) {
    const id = buffer[offset];
    const len = buffer.readUInt32LE(offset + 1);
    if (buffer.length - offset - 5 < len) break;
    packets.push({id, data: buffer.subarray(offset + 5, offset + 5 + len)});
    offset += 5 + len;
  }
  return {packets, rest: buffer.subarray(offset)};
}

type Conn = {socket: net.Socket; read: (n: number) => Promise<Buffer>; rest: () => Buffer; ended: () => boolean; onData: (fn: () => void) => void};

function connect(timeoutMs: number, signal?: AbortSignal): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({host: ADB_SERVER.host, port: ADB_SERVER.port});
    socket.setNoDelay(true);
    let buffered = Buffer.alloc(0);
    let ended = false;
    const waiters: (() => void)[] = [];
    const notify = () => waiters.splice(0).forEach(fn => fn());
    socket.on('data', chunk => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > MAX_OUTPUT + 1024) socket.destroy(new AdbSocketError('ADB output exceeded limit', false));
      notify();
    });
    socket.on('end', () => {
      ended = true;
      notify();
    });
    socket.on('close', () => {
      ended = true;
      notify();
    });
    const timer = setTimeout(() => socket.destroy(new AdbSocketError('ADB socket timed out', true)), timeoutMs);
    timer.unref();
    const onAbort = () => socket.destroy(new AdbSocketError('ADB socket aborted', false));
    signal?.addEventListener('abort', onAbort, {once: true});
    socket.on('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    });
    const failed = (e: any) => reject(e instanceof AdbSocketError ? e : new AdbSocketError('ADB server unreachable: ' + (e?.code ?? e?.message ?? e), true));
    socket.once('error', failed);
    socket.once('connect', () => {
      socket.off('error', failed);
      const conn: Conn = {
        socket,
        read: n => new Promise((res, rej) => {
          const attempt = () => {
            if (buffered.length >= n) {
              const out = buffered.subarray(0, n);
              buffered = buffered.subarray(n);
              res(out);
            } else if (ended) rej(new AdbSocketError('ADB connection closed mid-response', true));
            else waiters.push(attempt);
          };
          attempt();
        }),
        rest: () => {
          const out = buffered;
          buffered = Buffer.alloc(0);
          return out;
        },
        ended: () => ended,
        onData: fn => waiters.push(fn),
      };
      socket.on('error', () => notify());
      resolve(conn);
    });
  });
}

async function request(conn: Conn, req: string) {
  conn.socket.write(encodeRequest(req));
  const status = (await conn.read(4)).toString('ascii');
  if (status === 'OKAY') return;
  if (status === 'FAIL') {
    const len = parseInt((await conn.read(4)).toString('ascii'), 16);
    const message = (await conn.read(Number.isFinite(len) ? len : 0)).toString('utf8');
    // `device not found/offline/unauthorized` is a real device state, not a transport problem.
    throw new AdbSocketError('ADB: ' + redactText(message).slice(0, 200), false);
  }
  throw new AdbSocketError('ADB protocol violation: ' + JSON.stringify(status), true);
}

/** Read everything until the device closes the stream. */
async function drain(conn: Conn): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const part = conn.rest();
    if (part.length) {
      chunks.push(part);
      size += part.length;
      if (size > MAX_OUTPUT) break;
    }
    if (conn.ended()) break;
    await new Promise<void>(resolve => conn.onData(resolve));
  }
  return Buffer.concat(chunks);
}

/** `adb -s <serial> shell <args…>` over the smart socket. Output is redacted like the CLI path (`run()`). */
export async function adbSocketShell(serial: string, args: string[], opts: {timeoutMs?: number; signal?: AbortSignal; legacy?: boolean} = {}) {
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(serial)) throw new AdbSocketError('Invalid device serial', false);
  const conn = await connect(opts.timeoutMs ?? 15000, opts.signal);
  try {
    await request(conn, 'host:transport:' + serial);
    const command = shellCommand(args);
    if (opts.legacy) {
      await request(conn, 'shell:' + command);
      const out = await drain(conn);
      return {code: 0, stdout: redactText(out.toString('utf8')), stderr: ''};
    }
    try {
      await request(conn, 'shell,v2,raw:' + command);
    } catch (e: any) {
      if (!/unknown service|closed/i.test(String(e?.message))) throw e;
      conn.socket.destroy();
      return adbSocketShell(serial, args, {...opts, legacy: true});
    }
    let stdout = '', stderr = '', code: number | undefined, pending = Buffer.alloc(0);
    for (;;) {
      const chunk = conn.rest();
      if (chunk.length) {
        const {packets, rest} = parseShellV2(Buffer.concat([pending, chunk]));
        pending = Buffer.from(rest);
        for (const p of packets) {
          if (p.id === 1 && stdout.length < MAX_OUTPUT) stdout += p.data.toString('utf8');
          else if (p.id === 2 && stderr.length < MAX_OUTPUT) stderr += p.data.toString('utf8');
          else if (p.id === 3) code = p.data[0] ?? 0;
        }
      }
      if (code !== undefined || conn.ended()) break;
      await new Promise<void>(resolve => conn.onData(resolve));
    }
    if (code === undefined) throw new AdbSocketError('ADB shell stream ended without an exit status', true);
    return {code, stdout: redactText(stdout), stderr: redactText(stderr)};
  } finally {
    conn.socket.destroy();
  }
}

/** `adb -s <serial> exec-out <args…>` (binary-safe, e.g. `screencap -p`) over the smart socket. */
export async function adbSocketExec(serial: string, args: string[], opts: {timeoutMs?: number; signal?: AbortSignal} = {}): Promise<Buffer> {
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(serial)) throw new AdbSocketError('Invalid device serial', false);
  const conn = await connect(opts.timeoutMs ?? 15000, opts.signal);
  try {
    await request(conn, 'host:transport:' + serial);
    await request(conn, 'exec:' + shellCommand(args));
    return await drain(conn);
  } finally {
    conn.socket.destroy();
  }
}

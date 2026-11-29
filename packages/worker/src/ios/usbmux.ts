import net from 'node:net';
import {plistToJson} from './xcrun.ts';

/**
 * USB tunnel to a TCP port on a physical iPhone, through macOS `usbmuxd` (the daemon Xcode and Finder use).
 * No extra tool: the protocol is a 16-byte little-endian header (length, version 1, type 8 = plist, tag) and an
 * XML plist body. After a successful `Connect` the same socket carries raw bytes to the device port, which is how
 * TestingAgent reaches the app's Dart VM service (it listens on the phone's loopback). The host side listens on
 * 127.0.0.1 only. The phone keeps its own network for the app's backend; nothing on the phone changes.
 */
export const USBMUXD_SOCKET = process.env.TESTINGAGENT_USBMUXD_SOCKET || '/var/run/usbmuxd';
const PLIST_MESSAGE = 8;

export type UsbmuxDevice = {deviceId: number; udid: string; connectionType: string};

const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Minimal XML plist for flat string/integer dictionaries (all the usbmux requests need). */
export function plistXml(dict: Record<string, string | number>): string {
  const body = Object.entries(dict).map(([k, v]) =>
    `\t<key>${esc(k)}</key>\n\t${typeof v === 'number' ? `<integer>${Math.trunc(v)}</integer>` : `<string>${esc(v)}</string>`}`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n${body}\n</dict>\n</plist>\n`;
}

export function encodeMessage(dict: Record<string, string | number>, tag = 1): Buffer {
  const body = Buffer.from(plistXml(dict), 'utf8');
  const header = Buffer.alloc(16);
  header.writeUInt32LE(16 + body.length, 0);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(PLIST_MESSAGE, 8);
  header.writeUInt32LE(tag, 12);
  return Buffer.concat([header, body]);
}

/** usbmux wants the port in network byte order inside a little-endian integer. */
export const muxPort = (port: number) => ((port & 0xff) << 8) | ((port >> 8) & 0xff);

/** Decode a plist reply with the system's own parser (macOS `plutil`), so no plist code of ours parses device data. */
export function decodePlist(body: Buffer): any {
  return plistToJson(body);
}

/** Read exactly one framed reply; resolves with the body and any bytes that arrived after it. */
function readReply(socket: net.Socket, timeoutMs: number): Promise<{body: Buffer; rest: Buffer}> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => done(new Error('usbmuxd reply timed out')), timeoutMs);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 16) return;
      const length = buf.readUInt32LE(0);
      if (length < 16 || length > 4 * 1024 * 1024) return done(new Error('usbmuxd reply has an invalid length'));
      if (buf.length < length) return;
      done(undefined, {body: buf.subarray(16, length), rest: buf.subarray(length)});
    };
    const onError = (e: Error) => done(e);
    const onClose = () => done(new Error('usbmuxd closed the connection'));
    function done(error?: Error, value?: {body: Buffer; rest: Buffer}) {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      if (error) reject(error);
      else resolve(value!);
    }
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

function openMux(): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(USBMUXD_SOCKET);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

const CLIENT = {ClientVersionString: 'testingagent-usbmux-1', ProgName: 'testingagent'};

/** USB-attached devices (Wi-Fi pairings are ignored: the tunnel is USB only). */
export async function listUsbDevices(timeoutMs = 5000): Promise<UsbmuxDevice[]> {
  const socket = await openMux();
  try {
    socket.write(encodeMessage({MessageType: 'ListDevices', ...CLIENT}));
    const {body} = await readReply(socket, timeoutMs);
    const list = decodePlist(body)?.DeviceList;
    return (Array.isArray(list) ? list : [])
      .map((d: any) => ({deviceId: Number(d?.DeviceID), udid: String(d?.Properties?.SerialNumber ?? ''), connectionType: String(d?.Properties?.ConnectionType ?? '')}))
      .filter(d => d.connectionType === 'USB' && Number.isInteger(d.deviceId) && d.udid);
  } finally {
    socket.destroy();
  }
}

/** usbmux serials drop the dash that `devicectl` shows (00008030-000C… vs 00008030000C…). */
export const sameUdid = (a: string, b: string) => a.replace(/-/g, '').toUpperCase() === b.replace(/-/g, '').toUpperCase();

/** One raw TCP stream to `port` on the device's loopback. */
export async function connectDevicePort(deviceId: number, port: number, timeoutMs = 5000): Promise<{socket: net.Socket; rest: Buffer}> {
  const socket = await openMux();
  try {
    socket.write(encodeMessage({MessageType: 'Connect', DeviceID: deviceId, PortNumber: muxPort(port), ...CLIENT}));
    const {body, rest} = await readReply(socket, timeoutMs);
    const reply = decodePlist(body);
    if (reply?.MessageType !== 'Result' || Number(reply?.Number) !== 0) {
      throw new Error(`usbmuxd refused the connection to device port ${port} (result ${reply?.Number})`);
    }
    return {socket, rest};
  } catch (e) {
    socket.destroy();
    throw e;
  }
}

export type UsbTunnel = {hostPort: number; devicePort: number; udid: string; close: () => Promise<void>};

/** Loopback listener that pipes every accepted connection to `devicePort` on the USB device `udid`. */
export async function openUsbTunnel(udid: string, devicePort: number): Promise<UsbTunnel> {
  const device = (await listUsbDevices()).find(d => sameUdid(d.udid, udid));
  if (!device) throw new Error('The iPhone is not attached over USB (usbmuxd does not list it)');
  const sockets = new Set<net.Socket>();
  const server = net.createServer(async client => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    client.pause();
    try {
      const {socket, rest} = await connectDevicePort(device.deviceId, devicePort);
      sockets.add(socket);
      socket.once('close', () => { sockets.delete(socket); client.destroy(); });
      client.once('close', () => socket.destroy());
      socket.on('error', () => client.destroy());
      client.on('error', () => socket.destroy());
      if (rest.length) client.write(rest);
      socket.pipe(client);
      client.pipe(socket);
      client.resume();
    } catch {
      client.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Tunnel listener has no port');
  return {
    hostPort: address.port, devicePort, udid,
    close: () => new Promise<void>(resolve => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}

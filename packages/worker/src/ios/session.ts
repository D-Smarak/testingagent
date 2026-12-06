import fs from 'node:fs';
import path from 'node:path';
import {FlutterBridge, type BridgeHost} from '../android/flutter-bridge.ts';
import {run, state} from '../runtime.ts';
import {readSimulatorReport} from './devices.ts';
import {assertIOSBundleId} from './policy.ts';
import {openUsbTunnel, type UsbTunnel} from './usbmux.ts';
import {spawnAppWithConsole} from './xcrun.ts';

/**
 * iOS device sessions for the TestingAgent companion (C6). Same safety model as `DeviceBroker`:
 * - the bundle ID must be on the exact local allowlist (`assertIOSBundleId`);
 * - the device needs an explicit per-device grant for that bundle (`.state/ios-grants.json`);
 * - every companion call is gated on "the granted app's process is still ours and alive".
 * Nothing here changes device settings, other apps or the home screen; uninstall is not offered.
 *
 * Simulator: the app shares the Mac's loopback, so its VM service is reachable directly.
 * Physical iPhone: the VM service listens on the phone's loopback and is reached through the USB tunnel.
 */
export type IosDeviceKind = 'simulator' | 'physical';
export type IosGrant = {udid: string; bundleId: string; kind: IosDeviceKind; grantedAt: string; note?: string};

const GRANTS = () => path.join(state, 'ios-grants.json');
const last4 = (udid: string) => '…' + udid.replace(/-/g, '').slice(-4);

export function readGrants(): IosGrant[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(GRANTS(), 'utf8'));
    return Array.isArray(parsed) ? parsed.filter(g => g && typeof g.udid === 'string' && typeof g.bundleId === 'string') : [];
  } catch {
    return [];
  }
}

export function writeGrants(grants: IosGrant[]) {
  fs.mkdirSync(path.dirname(GRANTS()), {recursive: true});
  fs.writeFileSync(GRANTS(), JSON.stringify(grants, null, 2) + '\n', {mode: 0o600});
}

export function assertGranted(udid: string, bundleId: string): IosGrant {
  assertIOSBundleId(bundleId);
  const grant = readGrants().find(g => g.udid === udid && g.bundleId === bundleId);
  if (!grant) throw new Error(`No iOS grant for ${bundleId} on device ${last4(udid)} (scripts/ios-device.ts grant)`);
  return grant;
}

export class IosAppSession implements BridgeHost {
  private child?: ReturnType<typeof spawnAppWithConsole>;
  private log = '';
  private exited = false;
  private tunnels = new Map<number, UsbTunnel>();
  bridge?: FlutterBridge;
  readonly startedAt = Date.now();

  constructor(readonly udid: string, readonly bundleId: string, readonly kind: IosDeviceKind, private readonly signal?: AbortSignal) {}

  /** App console so far (stdout/stderr of the launched process). Callers redact before storing. */
  get consoleText() { return this.log; }
  get alive() { return !!this.child && !this.exited; }

  async start(timeoutMs = 45_000): Promise<FlutterBridge> {
    assertGranted(this.udid, this.bundleId);
    if (this.child && !this.exited) await this.stop();
    await this.bridge?.close().catch(() => undefined);
    this.bridge = undefined;
    // A relaunch must never reuse the previous process's announcement (its port and auth are dead).
    this.log = '';
    this.exited = false;
    const child = spawnAppWithConsole({kind: this.kind, udid: this.udid, bundleId: this.bundleId});
    this.child = child;
    const append = (b: Buffer) => {
      if (this.child !== child) return;
      this.log += b.toString('utf8');
      if (this.log.length > 2_000_000) this.log = this.log.slice(-1_000_000);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.once('exit', () => { if (this.child === child) this.exited = true; });
    const deadline = Date.now() + timeoutMs;
    while (!/TA_VM_SERVICE http:\/\/127\.0\.0\.1:\d+\//.test(this.log)) {
      if (this.exited) throw new Error('The app exited before announcing its VM service (crash, or the companion overlay is missing)');
      if (Date.now() > deadline) throw new Error('The app did not announce TA_VM_SERVICE within ' + Math.round(timeoutMs / 1000) + ' s');
      this.signal?.throwIfAborted();
      await new Promise(r => setTimeout(r, 250));
    }
    this.bridge = await new FlutterBridge(this, this.signal).connect(this.log, 20_000);
    return this.bridge;
  }

  // --- BridgeHost -------------------------------------------------------------------------------------------
  async forward(devicePort: number, _hostPort: number): Promise<number> {
    if (this.kind === 'simulator') return devicePort;
    const tunnel = await openUsbTunnel(this.udid, devicePort);
    this.tunnels.set(tunnel.hostPort, tunnel);
    return tunnel.hostPort;
  }

  async removeForward(hostPort: number) {
    const tunnel = this.tunnels.get(hostPort);
    this.tunnels.delete(hostPort);
    await tunnel?.close();
  }

  /** The launched process is the granted app and still running (the companion's lifecycle check adds "resumed"). */
  async assertForeground() {
    assertGranted(this.udid, this.bundleId);
    if (!this.alive) throw new Error('policyBlocked: the granted iOS app is no longer running');
  }
  async assertForegroundFresh(_ttlMs?: number) { await this.assertForeground(); }
  invalidateForeground() {}

  async stop() {
    await this.bridge?.close().catch(() => undefined);
    this.bridge = undefined;
    for (const t of this.tunnels.values()) await t.close().catch(() => undefined);
    this.tunnels.clear();
    if (this.child && !this.exited) {
      this.child.kill('SIGINT');
      await new Promise(r => setTimeout(r, 1500));
      if (!this.exited) this.child.kill('SIGKILL');
    }
  }
}

/** Simulator helpers (TestingAgent creates and owns `ta-*` simulators only). */
export async function simctl(args: string[], timeoutMs = 120_000) {
  const res = await run('/usr/bin/xcrun', ['simctl', ...args], {timeout: timeoutMs});
  if (res.code !== 0) throw new Error(`simctl ${args[0]} failed (${res.code}): ${res.stderr.slice(-300)}`);
  return res;
}

export async function ensureTaSimulator(name = 'ta-iphone', deviceType = 'iPhone 17'): Promise<string> {
  const report = await readSimulatorReport();
  const all = Object.values(report.devices as Record<string, any[]>).flat();
  const existing = all.find(d => d.name === name && d.isAvailable);
  const udid = existing?.udid ?? (await simctl(['create', name, deviceType])).stdout.trim();
  if (existing?.state !== 'Booted') await simctl(['bootstatus', udid, '-b'], 300_000);
  return udid;
}

export async function installApp(kind: IosDeviceKind, udid: string, bundleId: string, appDir: string) {
  assertGranted(udid, bundleId);
  if (kind === 'simulator') await simctl(['install', udid, appDir], 300_000);
  else {
    const res = await run('/usr/bin/xcrun', ['devicectl', 'device', 'install', 'app', '--device', udid, appDir], {timeout: 600_000});
    if (res.code !== 0) throw new Error(`devicectl install failed (${res.code}): ${res.stderr.slice(-300)}`);
  }
}

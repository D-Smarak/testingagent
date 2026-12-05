/**
 * W11 self-care: emulator keep-alive (`TESTINGAGENT_AVD_KEEP`, site mac-lab only, like `TESTINGAGENT_AVD_MAX_RUNNING`).
 * A listed `ta-*` AVD that is not running is started again on its own console port, so its adb serial
 * (`emulator-<port>`) stays the one the night campaign addresses. Starts go through `avdStart` (memory floor,
 * max-running rule, port checks, pid-file guard, `scripts/oom-first.py`). It never stops, wipes, recreates or
 * reconfigures an AVD and never looks at a non-`ta-` AVD or a physical device.
 */
import {avdMaxRunning, validAvdPort} from './avd.ts';

export type AvdKeepEntry = {name: string; port: number};
export type AvdKeepConfig = {entries: AvdKeepEntry[]; errors: string[]; enabled: boolean};

const NAME = /^ta-[a-z0-9-]{1,40}$/;
export const AVD_KEEP_INTERVAL_MS = 2 * 60_000;
export const AVD_KEEP_MAX_FAILURES = 3;
export const AVD_KEEP_FAILURE_WINDOW_MS = 30 * 60_000;
export const AVD_KEEP_BACKOFF_MS = 30 * 60_000;

/**
 * Parse `<avd-name>:<port>,…`. Invalid items are dropped with a reason; at most `avdMaxRunning()` entries are kept
 * (the rest are dropped with a reason). Off (no entries) on any site other than mac-lab.
 */
export function parseAvdKeep(raw: string | undefined, site: string | undefined, maxRunningRaw?: string): AvdKeepConfig {
  const items = (raw ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (!items.length) return {entries: [], errors: [], enabled: false};
  if (site !== 'mac-lab') return {entries: [], errors: [`TESTINGAGENT_AVD_KEEP is honoured only on site mac-lab; this site is ${site ?? 'unset'}`], enabled: false};
  const {max} = avdMaxRunning(site, maxRunningRaw);
  const entries: AvdKeepEntry[] = [], errors: string[] = [];
  for (const item of items) {
    const m = /^([^:]+):(\d+)$/.exec(item);
    if (!m) { errors.push(`${item}: expected <ta-name>:<port>`); continue; }
    const name = m[1]!, port = Number(m[2]);
    if (!NAME.test(name)) { errors.push(`${item}: AVD name must match ^ta-[a-z0-9-]{1,40}$`); continue; }
    if (!validAvdPort(port)) { errors.push(`${item}: port must be an even number from 5554 to 5584`); continue; }
    if (entries.some(e => e.name === name)) { errors.push(`${item}: ${name} is listed twice`); continue; }
    if (entries.some(e => e.port === port)) { errors.push(`${item}: port ${port} is listed twice`); continue; }
    if (entries.length >= max) { errors.push(`${item}: more entries than TESTINGAGENT_AVD_MAX_RUNNING allows (${max})`); continue; }
    entries.push({name, port});
  }
  return {entries, errors, enabled: entries.length > 0};
}

export type AvdKeepDeps = {
  /** Running emulators, AVD name → serial (`runningAvds`). */
  running: () => Promise<Map<string, string>>;
  /** Pid of a still-alive emulator process spawned for this AVD (`avdBootingPid`): booting or not yet visible to adb. */
  bootingPid: (name: string) => number | undefined;
  /** `avdStart(name, undefined, port)`. */
  start: (name: string, port: number) => Promise<{serial?: string}>;
  now: () => number;
  log: (line: string) => void;
};

/** Decision for one entry at one tick (pure). */
export type KeepDecision = {action: 'none'; why: 'running' | 'booting' | 'backoff'; until?: number} | {action: 'start'};

export class AvdKeeper {
  private lastTick = -Infinity;
  private inFlight: Promise<void> | undefined;
  private failures = new Map<string, number[]>();
  private backoffUntil = new Map<string, number>();
  constructor(readonly config: AvdKeepConfig, private deps: AvdKeepDeps, private intervalMs = AVD_KEEP_INTERVAL_MS) {}

  decide(entry: AvdKeepEntry, running: Map<string, string>, now: number): KeepDecision {
    if (running.has(entry.name)) return {action: 'none', why: 'running'};
    const until = this.backoffUntil.get(entry.name);
    if (until !== undefined && now < until) return {action: 'none', why: 'backoff', until};
    if (this.deps.bootingPid(entry.name)) return {action: 'none', why: 'booting'};
    return {action: 'start'};
  }

  private recordFailure(name: string, now: number) {
    const recent = (this.failures.get(name) ?? []).filter(t => now - t < AVD_KEEP_FAILURE_WINDOW_MS);
    recent.push(now);
    if (recent.length >= AVD_KEEP_MAX_FAILURES) {
      this.backoffUntil.set(name, now + AVD_KEEP_BACKOFF_MS);
      this.failures.set(name, []);
      return true;
    }
    this.failures.set(name, recent);
    return false;
  }

  /**
   * Called from the heartbeat timer; returns at once. Runs at most once per interval and never while its previous pass
   * (a boot can take minutes) is still going. Entries are started one after another, never in parallel.
   */
  tick(): Promise<void> | undefined {
    if (!this.config.enabled || this.inFlight) return undefined;
    const now = this.deps.now();
    if (now - this.lastTick < this.intervalMs) return undefined;
    this.lastTick = now;
    this.inFlight = this.pass().catch(e => this.deps.log(`avd-keep error ${String((e as Error)?.message ?? e).slice(0, 200)}`)).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private async pass() {
    let running: Map<string, string>;
    try { running = await this.deps.running(); } catch (e) {
      this.deps.log(`avd-keep skipped: cannot list running emulators (${String((e as Error)?.message ?? e).slice(0, 120)})`);
      return;
    }
    for (const entry of this.config.entries) {
      const d = this.decide(entry, running, this.deps.now());
      if (d.action === 'none') {
        if (d.why === 'booting') this.deps.log(`avd-keep ${entry.name}:${entry.port} not visible to adb but its emulator process is alive (booting); no start`);
        continue;
      }
      this.deps.log(`avd-keep ${entry.name}:${entry.port} not running; starting`);
      try {
        const r = await this.deps.start(entry.name, entry.port);
        this.failures.set(entry.name, []);
        this.deps.log(`avd-keep ${entry.name}:${entry.port} started ok${r?.serial ? ` serial=${r.serial}` : ''}`);
        running = await this.deps.running().catch(() => running);
      } catch (e) {
        const msg = String((e as Error)?.message ?? e).slice(0, 200);
        const backedOff = this.recordFailure(entry.name, this.deps.now());
        this.deps.log(`avd-keep ${entry.name}:${entry.port} start failed: ${msg}${backedOff ? `; ${AVD_KEEP_MAX_FAILURES} failures within 30 min, no further start for 30 min` : ''}`);
      }
    }
  }
}

/**
 * W10 X5.2 scenario clocks. The orchestrator only reads time and sleeps through this interface, so the same code
 * runs on real devices (wall clock) and in unit tests / the gym (virtual time: deterministic, no real waiting).
 */
export interface ScenarioClock {
  /** Milliseconds since the run started. */
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const abortError = () => Object.assign(Error('Scenario aborted'), {name: 'AbortError'});

export function realClock(): ScenarioClock {
  const t0 = performance.now();
  return {
    now: () => Math.round(performance.now() - t0),
    sleep: (ms, signal) => new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, Math.max(0, ms));
      const onAbort = () => { clearTimeout(timer); reject(abortError()); };
      signal?.addEventListener('abort', onAbort, {once: true});
    }),
  };
}

/**
 * Virtual time. A sleeper registers a wake-up time; the pump advances the clock to the earliest wake-up only after
 * every pending promise continuation has run (one macrotask turn with nothing else to do), so concurrent roles
 * interleave deterministically by virtual time and ties resolve in registration order.
 */
export class VirtualClock implements ScenarioClock {
  private t = 0;
  private seq = 0;
  private readonly timers: {at: number; seq: number; resolve: () => void}[] = [];
  private pumping = false;
  now() { return this.t; }
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      const timer = {at: this.t + Math.max(0, ms), seq: this.seq++, resolve: () => { signal?.removeEventListener('abort', onAbort); resolve(); }};
      const onAbort = () => {
        const i = this.timers.indexOf(timer);
        if (i >= 0) this.timers.splice(i, 1);
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, {once: true});
      this.timers.push(timer);
      this.pump();
    });
  }
  /** Advance to the next wake-up once the microtask queue has drained. */
  private pump() {
    if (this.pumping) return;
    this.pumping = true;
    setImmediate(() => {
      this.pumping = false;
      if (!this.timers.length) return;
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.timers.shift()!;
      this.t = Math.max(this.t, next.at);
      next.resolve();
      if (this.timers.length) this.pump();
    });
  }
}

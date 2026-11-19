/**
 * Local monotonic lease watchdog. The coordinator's fence stops stale *results*; this stops a
 * partitioned worker from continuing *side effects* (device taps, installs) after its lease could
 * have been reassigned. Deadlines are measured from when a successful request was SENT.
 */
export class LeaseExpiredError extends Error {
  constructor() {
    super('Local lease deadline passed; stopping side effects');
    this.name = 'LeaseExpiredError';
  }
}

export class LeaseGuard {
  private deadline: number;
  constructor(
    sentAt: number,
    leaseSeconds: number,
    private readonly marginMs = 15_000,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.deadline = sentAt + leaseSeconds * 1000 - marginMs;
  }
  /** Extend from a successful heartbeat whose request left at `sentAt`. Never moves the deadline backwards. */
  renewed(sentAt: number, leaseSeconds: number) {
    this.deadline = Math.max(this.deadline, sentAt + leaseSeconds * 1000 - this.marginMs);
  }
  remainingMs() {
    return this.deadline - this.now();
  }
  valid() {
    return this.remainingMs() > 0;
  }
  assertValid() {
    if (!this.valid()) throw new LeaseExpiredError();
  }
}

/** Abort the job when the local deadline passes. Returns a stop function. */
export function startWatchdog(guard: LeaseGuard, controller: AbortController, intervalMs = 1000, timers = {setInterval, clearInterval}) {
  const timer = timers.setInterval(() => {
    if (!guard.valid() && !controller.signal.aborted) controller.abort(new LeaseExpiredError());
  }, intervalMs);
  (timer as any).unref?.();
  return () => timers.clearInterval(timer);
}

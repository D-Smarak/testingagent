import {useEffect, useRef, useState} from 'react';

/** Live coordinator events (M9 SSE). Same-origin `EventSource` sends the admin session cookie; no token in the URL. */
export type LiveEvent = {type: string; id: string; data: any; receivedAt: number};
export type LiveState = {connected: boolean; lastEventAt: number | null; resets: number; steps: Record<string, LiveEvent[]>};

const REFRESH_TYPES = new Set(['job.updated', 'incident.updated', 'decision_card.created', 'decision_card.updated', 'experiment.updated', 'bus.reset']);
const ALL_TYPES = [...REFRESH_TYPES, 'job.step', 'worker.heartbeat'];

/**
 * Subscribe once per signed-in session. `onChange` (a reconcile, e.g. `/overview`) runs on changes that affect the
 * overview, coalesced to at most one call per `coalesceMs`; per-step progress is kept in memory for live run cards.
 * EventSource reconnects by itself and resumes with Last-Event-ID; a 30 s reconcile remains as a low-frequency fallback.
 */
export function useLiveEvents(enabled: boolean, onChange: () => void, opts: {coalesceMs?: number; fallbackMs?: number} = {}): LiveState {
  const [state, setState] = useState<LiveState>({connected: false, lastEventAt: null, resets: 0, steps: {}});
  const change = useRef(onChange);
  change.current = onChange;
  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') return;
    const coalesceMs = opts.coalesceMs ?? 120;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (pending) return;
      pending = setTimeout(() => {
        pending = undefined;
        change.current();
      }, coalesceMs);
    };
    const source = new EventSource('/api/v1/events/stream?types=' + ALL_TYPES.join(','));
    source.onopen = () => setState(s => ({...s, connected: true}));
    source.onerror = () => setState(s => ({...s, connected: false}));
    const handle = (type: string) => (msg: MessageEvent) => {
      let data: any = {};
      try {
        data = JSON.parse(msg.data);
      } catch {
        return;
      }
      const event: LiveEvent = {type, id: msg.lastEventId, data, receivedAt: Date.now()};
      (window as any).__taLastLiveEvent = event;
      setState(s => {
        const next: LiveState = {...s, connected: true, lastEventAt: event.receivedAt, resets: s.resets + (type === 'bus.reset' ? 1 : 0)};
        if (type === 'job.step' && typeof data.jobId === 'string') {
          const list = [...(s.steps[data.jobId] ?? []), event].slice(-50);
          next.steps = {...s.steps, [data.jobId]: list};
        }
        return next;
      });
      if (REFRESH_TYPES.has(type)) schedule();
    };
    for (const type of ALL_TYPES) source.addEventListener(type, handle(type) as EventListener);
    const fallback = setInterval(() => change.current(), opts.fallbackMs ?? 30_000);
    return () => {
      source.close();
      clearInterval(fallback);
      if (pending) clearTimeout(pending);
    };
  }, [enabled]);
  return state;
}

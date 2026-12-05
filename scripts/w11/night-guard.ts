import http from 'node:http';
import https from 'node:https';

/**
 * W11 Y0.1: staging health guard. D-39: a median above `factor` x baseline is recorded (capacity data), not a stop; the
 * campaign stops only on real failure in two measurements 60 s apart: a URL mostly non-2xx/timed out, or a median above `stopMs`. Pure decision logic plus a thin fetch-based measurement. Reimplemented instead of
 * parsing infra/fleet/contabo/staging-baseline.sh: that script runs 3 rounds with sleeps (minutes) and prints text for humans.
 */
export const DEFAULT_STOP_MS = 2000;
export type Baseline = {factor: number; requests: number; stopMs: number; urls: {url: string; baselineMs: number}[]};
export type UrlSample = {ms: number; code: number};
/** `slow`: median above factor x baseline (recorded only). `over`: median above stopMs. `bad`: more than half non-2xx or timed out. */
export type UrlStat = {url: string; n: number; medianMs: number; limitMs: number; non2xx: number; slow: boolean; over: boolean; bad: boolean};
/** `flagged`: anything above the 3x line or bad (worth a log line). `alarm`: a real failure (over stopMs or bad), the only stop candidate. */
export type Measurement = {at: string; urls: UrlStat[]; slow: string[]; over: string[]; bad: string[]; flagged: boolean; alarm: boolean; stopMs: number};
export type GuardDecision = {stop: boolean; reason?: 'slow' | 'non-2xx'; first: Measurement; second?: Measurement};

export const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function parseBaseline(raw: any): Baseline {
  if (!raw || !Number.isFinite(raw.factor) || raw.factor <= 0 || !Array.isArray(raw.urls) || !raw.urls.length) throw Error('Invalid staging baseline file');
  for (const u of raw.urls) if (typeof u?.url !== 'string' || !(u.baselineMs > 0)) throw Error('Invalid staging baseline entry');
  return {factor: raw.factor, requests: Number.isInteger(raw.requests) && raw.requests > 0 ? raw.requests : 5,
    stopMs: Number.isFinite(raw.stopMs) && raw.stopMs > 0 ? raw.stopMs : DEFAULT_STOP_MS, urls: raw.urls.map((u: any) => ({url: u.url, baselineMs: u.baselineMs}))};
}

export function evaluate(baseline: Baseline, samples: Record<string, UrlSample[]>, at = new Date().toISOString()): Measurement {
  const urls: UrlStat[] = baseline.urls.map(({url, baselineMs}) => {
    const s = samples[url] ?? [];
    const non2xx = s.filter(x => x.code < 200 || x.code > 299).length;
    const medianMs = median(s.map(x => x.ms)), limitMs = baseline.factor * baselineMs;
    // No samples at all counts as slow and bad: a guard that cannot measure must not report health.
    return {url, n: s.length, medianMs: Math.round(medianMs), limitMs, non2xx, slow: !s.length || medianMs > limitMs,
      over: !s.length || medianMs > baseline.stopMs, bad: !s.length || non2xx * 2 > s.length};
  });
  const slow = urls.filter(u => u.slow).map(u => u.url), over = urls.filter(u => u.over).map(u => u.url), bad = urls.filter(u => u.bad).map(u => u.url);
  return {at, urls, slow, over, bad, flagged: slow.length > 0 || bad.length > 0, alarm: over.length > 0 || bad.length > 0, stopMs: baseline.stopMs};
}

/**
 * D-39 (night and morning; `day` false). No alarm in the first measurement: go on (a median above the 3x line is only recorded). An alarm: the caller
 * waits 60 s and measures again; stop only when the second still shows a real failure (a median above stopMs: reason
 * `slow`; a URL mostly non-2xx or timed out: reason `non-2xx`).
 */
export function decide(first: Measurement, second?: Measurement, day = false): GuardDecision {
  const hit = (m: Measurement) => (day ? m.flagged : m.alarm);
  if (!hit(first) || !second || !hit(second)) return second ? {stop: false, first, second} : {stop: false, first};
  return {stop: true, reason: (day ? second.slow.length : second.over.length) ? 'slow' : 'non-2xx', first, second};
}

/**
 * CONTRACTS.md §4 (W11), D-39: by day, 11:00-19:00 Asia/Kathmandu (05:15-13:15 UTC), testers use staging and the old
 * rule stands: a median above factor x baseline (or a URL mostly failing) in both measurements stops the campaign.
 */
export function isDayWindow(at: Date | string | number): boolean {
  const d = new Date(at), minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  return minutes >= 5 * 60 + 15 && minutes < 13 * 60 + 15;
}

export type MeasureOpts = {requests: number; gapMs: number; timeoutMs: number; urlOverride?: string};
/** `urlOverride` is a base URL (http://127.0.0.1:port): every probe keeps its path but goes there (local tests only). */
export const probeUrl = (url: string, override?: string) => (override ? override.replace(/\/+$/, '') + new URL(url).pathname : url);

/**
 * One GET on a brand-new connection (TCP + TLS each time), as curl does in the baseline script: `agent: false` gives
 * every request its own agent (no pooling) and `connection: close` ends the socket after the response. Body is read in full.
 */
export function getOnce(url: string, timeoutMs: number): Promise<{code: number}> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === 'https:' ? https : http).request(u, {method: 'GET', agent: false, headers: {connection: 'close'}, timeout: timeoutMs}, res => {
      res.on('data', () => {});
      res.on('end', () => resolve({code: res.statusCode ?? 0}));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

export async function measure(baseline: Baseline, opts: MeasureOpts, get: typeof getOnce = getOnce): Promise<Measurement> {
  // Like staging-baseline.sh: strictly one request at a time, a pass over the URLs in file order, a pause (gapMs, 2 s in the script) between passes.
  const samples: Record<string, UrlSample[]> = Object.fromEntries(baseline.urls.map(u => [u.url, []]));
  for (let i = 0; i < opts.requests; i++) {
    for (const {url} of baseline.urls) {
      const t0 = performance.now();
      try {
        const r = await get(probeUrl(url, opts.urlOverride), opts.timeoutMs); // time to the full body, like `curl -o /dev/null`
        samples[url]!.push({ms: performance.now() - t0, code: r.code});
      } catch {
        samples[url]!.push({ms: opts.timeoutMs, code: 0});
      }
    }
    if (opts.gapMs && i < opts.requests - 1) await new Promise(r => setTimeout(r, opts.gapMs));
  }
  return evaluate(baseline, samples);
}

export const summarize = (m: Measurement) => m.urls.map(u => `${new URL(u.url).host}${new URL(u.url).pathname}=${u.medianMs}ms/${u.limitMs}${u.non2xx ? ` non2xx=${u.non2xx}/${u.n}` : ''}`).join(' ');

/** One line of `<state>.capacity.jsonl` (D-39): latency against the number of device jobs running at that moment. */
export type CapacityEntry = {at: string; slot: number | null; phase: 'check' | 'recheck'; runningJobs: number; alarm: boolean; aboveFactor: number;
  urls: {url: string; medianMs: number; non2xx: number; n: number}[]};
export const capacityEntry = (m: Measurement, slot: number | null, phase: CapacityEntry['phase'], runningJobs: number): CapacityEntry =>
  ({at: m.at, slot, phase, runningJobs, alarm: m.alarm, aboveFactor: m.slow.length, urls: m.urls.map(u => ({url: u.url, medianMs: u.medianMs, non2xx: u.non2xx, n: u.n}))});

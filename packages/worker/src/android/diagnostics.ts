import type {DeviceBroker} from './broker.ts';

export type Bounds = {left: number; top: number; right: number; bottom: number};

export function bounds(value: string): Bounds | undefined {
  const match = value.match(/\[(-?\d+),(-?\d+)\](?:\s?-\s?)?\[(-?\d+),(-?\d+)\]/);
  if (!match) return;
  const [, left, top, right, bottom] = match.map(Number);
  if (right > left && bottom > top) return {left, top, right, bottom};
}

export async function keyboardState(broker: DeviceBroker) {
  const ime = await broker.adb(['shell', 'dumpsys', 'input_method'], {timeout: 5000});
  const visible = ime.stdout.match(/\bmInputShown=(true|false)\b/)?.[1];
  if (ime.code !== 0 || !visible) throw Error('Android did not report keyboard visibility');
  if (visible === 'false') return {shown: false};
  const windows = await broker.adb(['shell', 'dumpsys', 'window', 'displays'], {timeout: 5000});
  const frame = windows.stdout.split('\n').filter(line => /\b(?:m)?type=ime\b/i.test(line) && /\b(?:m)?visible=true\b/i.test(line))
    .map(line => bounds(line.split(/\b(?:m)?frame=/i)[1] ?? '')).find(result => result);
  return {shown: true, frame};
}

/** Only package PIDs are used. Match exception signatures independently from log message bodies. */
export function flutterErrorCounts(log: string, since: number) {
  const patterns = {
    overflow: /RenderFlex overflowed/i,
    'layout-error': /RenderBox was not laid out/i,
    'disposed-state': /setState\(\) called after dispose/i,
    'uncaught-exception': /Unhandled Exception|FATAL EXCEPTION|PlatformDispatcher.*error/i,
    // Errors the framework caught (red error widgets in debug builds, gesture/image/service failures).
    // Overflows are already counted above, so they are excluded here.
    'framework-exception': /EXCEPTION CAUGHT BY (?!RENDERING LIBRARY)[A-Z ]+LIBRARY|Another exception was thrown: (?!A RenderFlex overflowed|RenderBox was not laid out)/,
  };
  const counts = Object.fromEntries(Object.keys(patterns).map(key => [key, 0]));
  for (const line of log.split('\n')) {
    const timestamp = Number(line.trim().split(/\s/, 1)[0]);
    if (!Number.isFinite(timestamp) || timestamp < since) continue;
    for (const [kind, pattern] of Object.entries(patterns)) if (pattern.test(line)) counts[kind]++;
  }
  return counts;
}

/** Values are nanosecond durations from rows for frames begun during the flow. */
function androidFrameRows(gfx: string) {
  const rows: {start: number; end: number}[] = [];
  let columns: string[] = [];
  for (const line of gfx.split('\n')) {
    if (line.startsWith('Flags,')) {
      columns = line.trim().split(',');
      continue;
    }
    if (line.trim() === '---PROFILEDATA---') columns = [];
    if (!columns.length || !/^0,/.test(line)) continue;
    const values = line.split(',').map(Number);
    const start = values[columns.indexOf('IntendedVsync')];
    const end = values[columns.indexOf('FrameCompleted')];
    if (start >= 0 && end > start && end < Number.MAX_SAFE_INTEGER) rows.push({start, end});
  }
  return rows;
}

export function latestAndroidFrame(gfx: string) {
  return androidFrameRows(gfx).reduce((latest, {start}) => Math.max(latest, start), 0);
}

export function frameStats(gfx: string, since: number) {
  return summarizeFrames(androidFrameRows(gfx).filter(({start}) => start >= since).map(({start, end}) => (end - start) / 1e6));
}

/** The isolated Flutter dev build emits timings without content or route data. */
export function flutterFrameStats(log: string, since: number) {
  const times: number[] = [];
  for (const line of log.split('\n')) {
    const timestamp = Number(line.trim().split(/\s/, 1)[0]);
    const durations = line.match(/\bTA_FRAME_TIMING_US ([0-9]+(?:,[0-9]+)*)\s*$/)?.[1];
    if (!durations || !Number.isFinite(timestamp) || timestamp < since) continue;
    for (const duration of durations.split(',').map(Number)) {
      if (Number.isSafeInteger(duration) && duration > 0) times.push(duration / 1000);
    }
  }
  return summarizeFrames(times);
}

function summarizeFrames(times: number[]) {
  const sorted = times.sort((a, b) => a - b);
  const slow = sorted.filter(ms => ms > 16.67).length;
  return {frames: sorted.length, over16ms: slow, p95Ms: sorted.length ? Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2)) : null};
}

const ERROR_HEAD = /RenderFlex overflowed|RenderBox was not laid out|setState\(\) called after dispose|Unhandled Exception|FATAL EXCEPTION|EXCEPTION CAUGHT BY [A-Z ]+LIBRARY|Another exception was thrown|ProviderException|Exception:|Error:/;

/**
 * Short, de-duplicated excerpts of package-scoped error lines at/after `since` (epoch seconds): the error head plus the
 * next two message lines. Timestamps, pids and log tags are stripped; callers must still redact before storing.
 */
export function flutterErrorExcerpts(log: string, since: number, max = 4): string[] {
  const rows = log.split('\n').map(line => {
    const timestamp = Number(line.trim().split(/\s/, 1)[0]);
    const message = line.replace(/^\s*[\d.]+\s+\d+\s+\d+\s+[VDIWEF]\s+[^:]+:\s?/, '').trim();
    return {timestamp, message};
  });
  const out: string[] = [];
  for (let i = 0; i < rows.length && out.length < max; i++) {
    const {timestamp, message} = rows[i];
    if (!Number.isFinite(timestamp) || timestamp < since || !ERROR_HEAD.test(message)) continue;
    const excerpt = [message, rows[i + 1]?.message, rows[i + 2]?.message].filter(Boolean).join(' | ')
      .replace(/[═─╡╞]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (excerpt && !out.includes(excerpt)) out.push(excerpt);
    i += 2;
  }
  return out;
}

/** Latest epoch-seconds timestamp present in a `logcat -v epoch` dump (0 when none). */
export function latestLogTimestamp(log: string): number {
  let latest = 0;
  for (const line of log.split('\n')) {
    const timestamp = Number(line.trim().split(/\s/, 1)[0]);
    if (Number.isFinite(timestamp) && timestamp > latest) latest = timestamp;
  }
  return latest;
}

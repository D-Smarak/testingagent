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

/**
 * Status bar height (px) of the default display from `dumpsys window displays` insets; undefined when not reported.
 * Android 11-12 print `InsetsSource type=ITYPE_STATUS_BAR frame=[l,t][r,b]`, Android 13+ `type=statusBars`. The first
 * frame anchored at the top edge is the default display's bar.
 */
export function parseStatusBarPx(dumpsysDisplays: string): number | undefined {
  for (const m of dumpsysDisplays.matchAll(/\btype=(?:ITYPE_STATUS_BAR|statusBars)\b[^\n]*?\bframe=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/g)) {
    const [top, bottom] = [Number(m[2]), Number(m[4])];
    if (top === 0 && bottom > 0 && bottom < 1000) return bottom;
  }
  return undefined;
}

/** Fixed fail-safe crop used when the status bar height is unknown (the pre-W10 behaviour). */
const FALLBACK_SHOT_CROP = 'crop=iw:ih*0.92:0:ih*0.08';

/**
 * ffmpeg crop that removes the status bar (owner notifications) from a physical-device screenshot. The crop is a
 * ratio of the image height, rounded up, so it also holds when the screenshot is scaled relative to the display.
 * Unknown or implausible heights (over a quarter of the screen) keep the fixed 8% fail-safe crop.
 */
export function safeShotCropFilter(screen: {width: number; height: number}, statusBarPx?: number): string {
  if (!statusBarPx || !(screen.height > 0) || statusBarPx <= 0 || statusBarPx >= screen.height * 0.25) return FALLBACK_SHOT_CROP;
  const ratio = Math.ceil((statusBarPx / screen.height) * 10_000) / 10_000;
  return `crop=iw:ih*${(1 - ratio).toFixed(4)}:0:ih*${ratio.toFixed(4)}`;
}

function summarizeFrames(times: number[]) {
  const sorted = times.sort((a, b) => a - b);
  const slow = sorted.filter(ms => ms > 16.67).length;
  return {frames: sorted.length, over16ms: slow, p95Ms: sorted.length ? Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2)) : null};
}

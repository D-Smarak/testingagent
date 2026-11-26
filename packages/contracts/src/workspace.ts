import {z} from 'zod';

/**
 * Workspace features modelled on Momentic's settings (2026-11-26): calendar schedules created from the dashboard,
 * owner-authored knowledge items the explorers read, and failure classification with per-category triage actions.
 */

// ---------- Calendar schedules ----------
export const SCHEDULE_FREQUENCIES = ['hourly', 'daily', 'weekdays', 'weekly'] as const;
export const calendarSchema = z.object({
  frequency: z.enum(SCHEDULE_FREQUENCIES),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timezone: z.string().min(1).max(64).refine(tz => {
    try {
      new Intl.DateTimeFormat('en-US', {timeZone: tz});
      return true;
    } catch {
      return false;
    }
  }, 'Unknown timezone'),
  /** weekly only: 0 = Sunday … 6 = Saturday. */
  weekday: z.number().int().min(0).max(6).optional(),
}).strict();
export type Calendar = z.infer<typeof calendarSchema>;

export const dashboardScheduleSchema = z.object({
  name: z.string().trim().min(1).max(60),
  calendar: calendarSchema,
  /** What to test on each run, in plain language (the explorer's goal). */
  goal: z.string().trim().min(3).max(300),
  platform: z.enum(['web', 'android']),
  environment: z.string().min(1).max(40),
  effort: z.enum(['low', 'medium', 'high']).default('medium'),
  /** web: the project's web target id (defaults to the first web target in the environment). */
  target: z.string().max(80).optional(),
  device: z.enum(['physical', 'emulator', 'any']).default('any'),
}).strict();
export type DashboardSchedule = z.infer<typeof dashboardScheduleSchema>;

/** Same effort table the New session page uses: steps / minutes per platform. */
export const EFFORT_BUDGET = {
  web: {low: {maxSteps: 8, maxMinutes: 3}, medium: {maxSteps: 15, maxMinutes: 6}, high: {maxSteps: 25, maxMinutes: 10}},
  android: {low: {maxSteps: 15, maxMinutes: 4}, medium: {maxSteps: 30, maxMinutes: 8}, high: {maxSteps: 60, maxMinutes: 15}},
} as const;

/** A stable slug for the schedules.name unique key. */
export const scheduleSlug = (name: string) => ('ui-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')).slice(0, 60).replace(/-+$/, '') || 'ui-schedule';

/** Wall-clock parts of an instant in a timezone. */
function zoned(ms: number, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short'})
    .formatToParts(new Date(ms)).map(p => [p.type, p.value]));
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  return {y: +parts.year, mo: +parts.month, d: +parts.day, h: +parts.hour, mi: +parts.minute, s: +parts.second, weekday};
}

/** UTC instant for a wall-clock time in a timezone (two-pass offset correction handles DST edges). */
function fromZoned(y: number, mo: number, d: number, h: number, mi: number, timeZone: string) {
  let guess = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 2; i++) {
    const z = zoned(guess, timeZone);
    const asUtc = Date.UTC(z.y, z.mo - 1, z.d, z.h, z.mi, z.s);
    guess += Date.UTC(y, mo - 1, d, h, mi) - asUtc;
  }
  return guess;
}

/** The first calendar slot strictly after `afterMs`. */
export function nextCalendarRun(cal: Calendar, afterMs: number): number {
  const [hh, mm] = cal.time.split(':').map(Number);
  if (cal.frequency === 'hourly') {
    // Every hour at :mm (the hour part of `time` is ignored).
    const z = zoned(afterMs, cal.timezone);
    let t = fromZoned(z.y, z.mo, z.d, z.h, mm, cal.timezone);
    while (t <= afterMs) t += 3_600_000;
    return t;
  }
  const start = zoned(afterMs, cal.timezone);
  for (let i = 0; i < 9; i++) {
    const day = new Date(Date.UTC(start.y, start.mo - 1, start.d + i));
    const t = fromZoned(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hh, mm, cal.timezone);
    const wd = day.getUTCDay();
    const okDay = cal.frequency === 'daily' || (cal.frequency === 'weekdays' && wd >= 1 && wd <= 5) || (cal.frequency === 'weekly' && wd === (cal.weekday ?? 1));
    if (okDay && t > afterMs) return t;
  }
  throw Error('No calendar slot within 9 days');
}

export function describeCalendar(cal: Calendar): string {
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  if (cal.frequency === 'hourly') return `Every hour at :${cal.time.slice(3)} (${cal.timezone})`;
  const when = cal.frequency === 'daily' ? 'Every day' : cal.frequency === 'weekdays' ? 'Weekdays' : `Every ${days[cal.weekday ?? 1]}`;
  return `${when} at ${cal.time} (${cal.timezone})`;
}

// ---------- Knowledge items ----------
export const KNOWLEDGE_CATEGORIES = {
  terminology: 'A product term and what it means, so the agent uses and recognises it correctly.',
  rule: 'A business rule the app must follow; the agent checks behaviour against it.',
  navigation: 'How to reach a screen or complete a step the agent would otherwise guess at.',
  'test-data': 'Which fixture data, accounts or inputs to use (never real passwords — use environment credentials).',
  'known-behavior': 'Behaviour that looks wrong but is intended, so the agent does not report it.',
} as const;
export type KnowledgeCategory = keyof typeof KNOWLEDGE_CATEGORIES;
export const knowledgeItemSchema = z.object({
  category: z.enum(Object.keys(KNOWLEDGE_CATEGORIES) as [KnowledgeCategory, ...KnowledgeCategory[]]),
  term: z.string().trim().min(1).max(120),
  definition: z.string().trim().min(1).max(2000),
  examples: z.array(z.string().trim().min(1).max(300)).max(10).default([]),
  platformScope: z.enum(['any', 'web', 'android', 'ios']).default('any'),
  environmentScope: z.string().min(1).max(40).default('any'),
  enabled: z.boolean().default(true),
}).strict();
export type KnowledgeItem = z.infer<typeof knowledgeItemSchema>;

/** Prompt block for explorers: compact, capped, one bullet per item. Items are owner-authored and hygiene-audited. */
export function knowledgePromptBlock(items: {category: string; term: string; definition: string; examples?: string[]}[], maxChars = 1800): string | undefined {
  if (!items.length) return undefined;
  const lines: string[] = [];
  let used = 0;
  for (const it of items) {
    const ex = it.examples?.length ? ` (e.g. ${it.examples.slice(0, 2).join('; ')})` : '';
    const line = `- [${it.category}] ${it.term}: ${it.definition.replace(/\s+/g, ' ')}${ex}`.slice(0, 400);
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

// ---------- Failure classification ----------
export const FAILURE_CATEGORIES = {
  bug: 'The app appears broken: unexpected errors, missing content, stuck or wrong behaviour.',
  'application-change': 'The app changed on purpose and the test or spec needs updating to match.',
  'test-authorship': 'The test itself needs an update, such as a clearer locator, assertion or step.',
  'test-setup': 'Missing setup, data, files, credentials, device grant or environment state.',
  infra: 'Infrastructure, outside services, device or browser instability, or slow-but-eventual behaviour.',
  'testingagent-issue': 'TestingAgent execution, model, caching or recovery behaviour caused the failure.',
  other: 'Does not fit another category.',
} as const;
export type FailureCategory = keyof typeof FAILURE_CATEGORIES;
export const TRIAGE_ACTIONS = ['fail', 'warn', 'heal'] as const;
export type TriageAction = (typeof TRIAGE_ACTIONS)[number];

export const classificationSettingsSchema = z.object({
  /** Pause automatic classification; findings stay unclassified until someone classifies them by hand. */
  paused: z.boolean().default(false),
  actions: z.record(z.enum(Object.keys(FAILURE_CATEGORIES) as [FailureCategory, ...FailureCategory[]]), z.enum(TRIAGE_ACTIONS)),
}).strict();
export type ClassificationSettings = z.infer<typeof classificationSettingsSchema>;
export const DEFAULT_CLASSIFICATION: ClassificationSettings = {
  paused: false,
  actions: {bug: 'fail', 'application-change': 'heal', 'test-authorship': 'heal', 'test-setup': 'warn', infra: 'heal', 'testingagent-issue': 'heal', other: 'fail'},
};

/**
 * Deterministic first-pass classification from the probe's defect class. Anything not clearly setup/infra/drift is a
 * bug: a wrong guess must err toward a human looking at it, never toward hiding a product failure.
 */
export function classifyDefect(defectClass: string | null | undefined): FailureCategory {
  const d = String(defectClass ?? '').toLowerCase();
  if (!d) return 'other';
  if (/^(login-failed|missing-credential|no-device|grant-missing|setup-)/.test(d)) return 'test-setup';
  if (/^(target-down|timeout-infra|device-offline|adb-|browser-crash|network-unreachable)/.test(d)) return 'infra';
  if (/^(spec-drift|contract-missing-endpoint|application-change)/.test(d)) return 'application-change';
  if (/^(locator-drift|selector-|flow-step-stale|test-authorship)/.test(d)) return 'test-authorship';
  if (/^(harness-|testingagent-|model-unavailable)/.test(d)) return 'testingagent-issue';
  return 'bug';
}

/** Bugs can never be auto-healed away: a 'heal' rule on `bug` is treated as 'fail'. */
export function triageActionFor(category: FailureCategory, settings: ClassificationSettings = DEFAULT_CLASSIFICATION): TriageAction {
  const a = settings.actions[category] ?? 'fail';
  return category === 'bug' && a === 'heal' ? 'fail' : a;
}

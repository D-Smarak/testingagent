import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CLASSIFICATION, calendarSchema, classifyDefect, dashboardScheduleSchema, knowledgePromptBlock, nextCalendarRun, scheduleSlug, triageActionFor,
} from '../../packages/contracts/src/index.ts';

test('calendar: weekdays at 09:00 Kathmandu skips the weekend and lands on 03:15 UTC', () => {
  const cal = calendarSchema.parse({frequency: 'weekdays', time: '09:00', timezone: 'Asia/Kathmandu'});
  // Friday 2026-11-27 10:00 Kathmandu (after the slot) → Monday 2026-11-30 09:00 local.
  const next = nextCalendarRun(cal, Date.UTC(2026, 10, 27, 4, 15));
  assert.equal(new Date(next).toISOString(), '2026-11-30T03:15:00.000Z');
});

test('calendar: daily is strictly after now; hourly uses the minute; weekly honours the weekday', () => {
  const at = Date.UTC(2026, 10, 26, 9, 0);
  assert.equal(new Date(nextCalendarRun({frequency: 'daily', time: '09:00', timezone: 'UTC'}, at)).toISOString(), '2026-11-27T09:00:00.000Z');
  assert.equal(new Date(nextCalendarRun({frequency: 'hourly', time: '00:30', timezone: 'UTC'}, at)).toISOString(), '2026-11-26T09:30:00.000Z');
  // 2026-11-26 is a Thursday; weekly on Sunday (0) → 2026-11-29.
  assert.equal(new Date(nextCalendarRun({frequency: 'weekly', time: '06:00', timezone: 'UTC', weekday: 0}, at)).toISOString(), '2026-11-29T06:00:00.000Z');
});

test('calendar: DST timezone keeps wall-clock time', () => {
  // US DST ends 2026-11-01: 09:00 New York is 13:00Z before, 14:00Z after.
  assert.equal(new Date(nextCalendarRun({frequency: 'daily', time: '09:00', timezone: 'America/New_York'}, Date.UTC(2026, 9, 30, 20))).toISOString(), '2026-10-31T13:00:00.000Z');
  assert.equal(new Date(nextCalendarRun({frequency: 'daily', time: '09:00', timezone: 'America/New_York'}, Date.UTC(2026, 10, 1, 20))).toISOString(), '2026-11-02T14:00:00.000Z');
});

test('calendar: rejects unknown timezone and bad time; schedule slug is valid', () => {
  assert.equal(calendarSchema.safeParse({frequency: 'daily', time: '25:00', timezone: 'UTC'}).success, false);
  assert.equal(calendarSchema.safeParse({frequency: 'daily', time: '09:00', timezone: 'Mars/Base'}).success, false);
  assert.match(scheduleSlug('Weekday smoke test!'), /^[a-z0-9][a-z0-9-]{0,60}$/);
  assert.equal(dashboardScheduleSchema.safeParse({name: 'x', calendar: {frequency: 'daily', time: '09:00', timezone: 'UTC'}, goal: 'Check cart', platform: 'ios', environment: 'local'}).success, false);
});

test('classification: unknown defects are bugs; a bug can never be healed', () => {
  assert.equal(classifyDefect('dead-control'), 'bug');
  assert.equal(classifyDefect('login-failed'), 'test-setup');
  assert.equal(classifyDefect('spec-drift'), 'application-change');
  assert.equal(classifyDefect(null), 'other');
  assert.equal(triageActionFor('bug', {...DEFAULT_CLASSIFICATION, actions: {...DEFAULT_CLASSIFICATION.actions, bug: 'heal'}}), 'fail');
  assert.equal(triageActionFor('test-setup'), 'warn');
});

test('knowledge prompt block is capped and one line per item', () => {
  const block = knowledgePromptBlock([{category: 'terminology', term: 'Diamonds', definition: 'In-app\ncurrency', examples: ['Buy 100 diamonds']}])!;
  assert.equal(block, '- [terminology] Diamonds: In-app currency (e.g. Buy 100 diamonds)');
  const many = Array.from({length: 50}, (_, i) => ({category: 'rule', term: 'R' + i, definition: 'x'.repeat(100)}));
  assert.ok(knowledgePromptBlock(many)!.length <= 1800);
  assert.equal(knowledgePromptBlock([]), undefined);
});

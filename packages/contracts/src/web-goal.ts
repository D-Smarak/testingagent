import {WEB_VIEWPORTS} from './device-profiles.ts';

/** True when the operator goal clearly targets the sign-in / login page itself (so the run should start signed out). */
export const goalTargetsSignIn = (goal: string): boolean => /\b(sign[- ]?in|log[- ]?in|login) (page|screen|form)\b/i.test(goal);

const PHONE_GOAL = /\b(phone|mobile|narrow|small screens?|small viewports?)\b|\b(2\d\d|3\d\d|4[0-2]\d)\s?px\b/i;
const TABLET_GOAL = /\btablets?\b/i;

/**
 * Viewports an explore job should cover: the first target viewport, plus the target's own phone-sized (and, when the goal
 * says tablet, tablet-sized) viewports when the goal asks for them. Only ids the target already declares; at most 3.
 */
export function goalViewports(goal: string | undefined, targetViewports: string[]): string[] {
  const first = targetViewports[0];
  if (!first) return [];
  const extra: string[] = [];
  const dims = (id: string) => WEB_VIEWPORTS.find(v => v.id === id);
  if (goal && PHONE_GOAL.test(goal)) extra.push(...targetViewports.filter(id => (dims(id)?.w ?? 9999) <= 480));
  if (goal && TABLET_GOAL.test(goal)) extra.push(...targetViewports.filter(id => { const w = dims(id)?.w ?? 0; return w > 480 && w <= 834 && dims(id)?.mobile; }));
  return [...new Set([first, ...extra])].slice(0, 3);
}

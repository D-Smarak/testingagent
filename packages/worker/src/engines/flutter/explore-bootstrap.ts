/**
 * W11: which field a manifest sign-in `type` step types into (pure).
 *
 * A step names its field by label (`field`). A Flutter build read through uiautomator exposes text fields with no label,
 * hint or description at all (first staging runs, 2026-12-05), so a step may also give `index` (the n-th text field of
 * the screen, in screen order) together with `whenVisible`: the positional choice is made only while a control whose
 * label is exactly `whenVisible` is on the screen, so credentials are never typed on a screen that is not the sign-in form.
 */
import type {MobileBootstrapStep} from '../../../../contracts/src/index.ts';
import type {ExploreAction} from './explore-graph.ts';

export type BootstrapTypeStep = Extract<MobileBootstrapStep, {kind: 'type'}>;
export type BootstrapTypeTarget = {match?: ExploreAction; byIndex: boolean; reason?: 'anchor-missing' | 'no-field'};

const norm = (v: string | undefined) => String(v ?? '').trim().toLowerCase();

export function bootstrapTypeTarget(actions: readonly ExploreAction[], step: BootstrapTypeStep): BootstrapTypeTarget {
  const fields = actions.filter(a => a.kind === 'textField');
  const named = (a: ExploreAction) => `${a.label} ${a.hint}`.toLowerCase().includes(step.field!.toLowerCase());
  // Without `index` the older fallback stands (any control whose label names the field). With `index` only a text field
  // matches by label, so a button such as "Email Login" is never taken for the Email field.
  const byLabel = step.field ? fields.find(named) ?? (step.index === undefined ? actions.find(named) : undefined) : step.index === undefined ? fields[0] : undefined;
  if (byLabel) return {match: byLabel, byIndex: false};
  if (step.index === undefined) return {byIndex: false, reason: 'no-field'};
  if (!step.whenVisible || !actions.some(a => norm(a.label) === norm(step.whenVisible))) return {byIndex: true, reason: 'anchor-missing'};
  const match = fields[step.index];
  return match ? {match, byIndex: true} : {byIndex: true, reason: 'no-field'};
}

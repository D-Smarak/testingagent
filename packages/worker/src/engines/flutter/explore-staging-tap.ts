/**
 * W11 staging lane: where a tap may land.
 *
 * First staging night (2026-12-05): two real accounts were followed although no control with a "follow" text was ever
 * chosen. The human input model moves a tap off the centre of its control (Gaussian offset, deliberate miss-taps), and
 * the touch landed on the Follow control beside a creator's name, and on the follow button inside a person's row.
 * The deny pattern is asked about the chosen control only, so it never saw the control that took the touch.
 *
 * On the staging lane a tap therefore goes to the exact centre of the chosen control, and it is skipped when a control
 * that is never tapped there (deny pattern, or no real text) would take the touch at that point.
 */
import {realControlTexts, STAGING_CREDENTIAL_FIELD, stagingTapRefusal, stagingTextEntryRefusal} from '../../../../contracts/src/index.ts';
import {controlDenied} from './explore-graph.ts';

export type TapBox = {left: number; top: number; right: number; bottom: number};
type NodeLike = {rect: readonly number[]; label?: string; hint?: string; identifier?: string; enabled?: boolean; button?: boolean; tap?: boolean};

/**
 * Boxes of the enabled tappable controls on screen that the staging lane never taps: any text is denied (the extractors'
 * own rule, `controlDenied`: as written and with identifiers split into words), or there is no real text.
 */
export function stagingForbiddenBoxes(nodes: readonly NodeLike[], denyRegex: RegExp): TapBox[] {
  const out: TapBox[] = [];
  for (const n of nodes) {
    if (!n.enabled || !(n.button || n.tap)) continue;
    const [left, top, right, bottom] = n.rect as [number, number, number, number];
    if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) continue;
    const texts = realControlTexts([n.label, n.hint, n.identifier]);
    if (!texts.length || controlDenied(denyRegex, texts)) out.push({left, top, right, bottom});
  }
  return out;
}

const area = (b: TapBox) => Math.max(0, b.right - b.left) * Math.max(0, b.bottom - b.top);
const sameBox = (a: TapBox, b: TapBox) => Math.abs(a.left - b.left) <= 2 && Math.abs(a.top - b.top) <= 2 && Math.abs(a.right - b.right) <= 2 && Math.abs(a.bottom - b.bottom) <= 2;

/**
 * Why a tap at `point` on the control with box `target` is skipped on the staging lane, or undefined when it may run.
 * A forbidden control takes the touch when its box holds the point and is not larger than the chosen control's box
 * (the smaller, deeper control wins the hit test). A larger forbidden box is a container around the chosen control.
 */
export function stagingTapPointRefusal(point: readonly [number, number], target: TapBox, forbidden: readonly TapBox[]): string | undefined {
  const [x, y] = point;
  const hit = forbidden.find(b => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom && area(b) <= area(target) && !sameBox(b, target));
  return hit ? 'The tap point lies on a control that is not tapped on the staging lane' : undefined;
}

type TouchStep = {kind: string; label?: string};
type TouchTarget = {label?: string; hint?: string; identifier?: string; unlabeled?: boolean; box: TapBox; center: [number, number]};

/**
 * Staging lane, for an explorer that sends its touches itself (the iOS explorer): where a tap-like step touches, or
 * why it is skipped. The same rules as the Android driver (`stagingInputRefusal` and `act`): the exact centre of the
 * chosen control, never a human-model point; no touch without a located control; no icon-only control; no text into an
 * unlabeled, phone, composer or sign-in data field; no touch that a forbidden control of the same snapshot would take.
 * Undefined for steps that touch no control (scroll, swipe, back, relaunch).
 */
export function stagingTouchPlan(step: TouchStep, target: TouchTarget | undefined, forbidden: readonly TapBox[]): {point: [number, number]} | {skip: string} | undefined {
  if (step.kind === 'double-tap') return {skip: 'A double tap is skipped on the staging lane (on a reel or a message it is a like)'};
  if (step.kind === 'ime-submit') return {skip: 'IME submit (ENTER/SEARCH) is skipped on the staging lane'};
  if (step.kind !== 'tap' && step.kind !== 'long-press' && step.kind !== 'type') return undefined;
  if (!target) return {skip: 'A touch with no located control is skipped on the staging lane'};
  let refusal: string | undefined;
  if (step.kind === 'type') {
    const texts = [target.label, target.hint, target.identifier, step.label];
    // An unlabeled field fails closed before any text is looked at (as the Android driver does).
    refusal = target.unlabeled ? 'Text entry into an unlabeled field is skipped on the staging lane'
      : realControlTexts(texts).some(t => STAGING_CREDENTIAL_FIELD.test(t)) ? 'Text entry into a sign-in data field is skipped on the staging lane'
      : stagingTextEntryRefusal(texts);
  } else refusal = stagingTapRefusal(target);
  refusal ??= stagingTapPointRefusal(target.center, target.box, forbidden);
  return refusal ? {skip: refusal} : {point: target.center};
}

export type StagingRefusedControl = {controlKey: string; kind: 'tap' | 'type'; reason: string};

/**
 * Staging lane: the controls of one snapshot that are never touched there, with the reason. A text field is judged by
 * its `type` plan, every other control by its `tap` plan.
 */
export function stagingRefusedControls(actions: readonly (TouchTarget & {controlKey: string; kind: string})[], forbidden: readonly TapBox[]): StagingRefusedControl[] {
  const refused: StagingRefusedControl[] = [];
  for (const a of actions) {
    const kind = a.kind === 'textField' ? 'type' as const : 'tap' as const;
    const plan = stagingTouchPlan({kind, label: a.label}, a, forbidden);
    if (plan && 'skip' in plan) refused.push({controlKey: a.controlKey, kind, reason: plan.skip});
  }
  return refused;
}

/**
 * Staging lane, for an explorer that takes refused controls out before it chooses: marks them as tried in the screen
 * graph's node of the state, and returns the ones newly marked. Without this a refused control stays "untried" for
 * ever, the rule policy offers it at every step on that state and never reaches scroll, the hop to another state, back
 * or relaunch. No transition is recorded, so a refused control is never counted as a dead control.
 */
export function markStagingRefused(node: {triedActionKeys: Set<string>} | undefined, actions: readonly (TouchTarget & {controlKey: string; kind: string})[],
  forbidden: readonly TapBox[]): StagingRefusedControl[] {
  if (!node) return [];
  const marked: StagingRefusedControl[] = [];
  for (const r of stagingRefusedControls(actions, forbidden)) {
    if (node.triedActionKeys.has(r.controlKey)) continue;
    node.triedActionKeys.add(r.controlKey);
    marked.push(r);
  }
  return marked;
}

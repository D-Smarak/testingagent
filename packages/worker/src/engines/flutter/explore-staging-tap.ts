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
import {realControlTexts} from '../../../../contracts/src/index.ts';

export type TapBox = {left: number; top: number; right: number; bottom: number};
type NodeLike = {rect: readonly number[]; label?: string; hint?: string; identifier?: string; enabled?: boolean; button?: boolean; tap?: boolean};

/** A control text with `_`, `-`, `.` and camelCase split into words, so `follow_button` and `followButton` read as "follow button". */
export const splitControlWords = (text: string): string => text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_\-.]+/g, ' ');

/** Boxes of the enabled tappable controls on screen that the staging lane never taps: any real text matches the deny pattern, or there is no real text. */
export function stagingForbiddenBoxes(nodes: readonly NodeLike[], denyRegex: RegExp): TapBox[] {
  const out: TapBox[] = [];
  for (const n of nodes) {
    if (!n.enabled || !(n.button || n.tap)) continue;
    const [left, top, right, bottom] = n.rect as [number, number, number, number];
    if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) continue;
    const texts = realControlTexts([n.label, n.hint, n.identifier]);
    if (!texts.length || texts.some(t => denyRegex.test(t) || denyRegex.test(splitControlWords(t)))) out.push({left, top, right, bottom});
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

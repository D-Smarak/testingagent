/**
 * Family 5 — accessibility: contrast (WCAG 2.x relative-luminance formula), touch target size (< 48 dp), unlabeled
 * controls, and text clipped at 1.3× text scale.
 * Plants: a 30 dp target; an unlabeled icon button; low-contrast body text; text clipped at 1.3×.
 * Decoys: a 30 dp icon whose hit area is 48 dp; disabled controls (WCAG exempts inactive components from contrast);
 * decorative images without a label; text clipped only at 2.0× (beyond the required scale); ellipsis by design.
 */
import type {CheckFinding} from '../explore-driver.ts';
import {routeShape} from '../../../../../contracts/src/finding-rank.ts';
import {controlShort, roleNoun} from '../finding-text.ts';
import {dedupe, finding, type CheckFamily} from './common.ts';
import type {Rect} from './f04-visual-diff.ts';

export const ACCESSIBILITY = 'accessibility';

export type A11yNode = {
  label: string;
  role: 'button' | 'icon-button' | 'link' | 'textField' | 'checkbox' | 'switch' | 'tab' | 'image' | 'text';
  interactive: boolean;
  enabled?: boolean;
  /** Excluded from semantics on purpose (decorative image, divider). */
  decorative?: boolean;
  /** Layout box in dp (logical pixels). */
  rectDp: Rect;
  /** Touch/hit area in dp when larger than the visible box (padding, `MaterialTapTargetSize.padded`). */
  hitRectDp?: Rect;
  /** Colours as #rgb, #rrggbb or #rrggbbaa (alpha composited over `bg`). */
  fg?: string;
  bg?: string;
  fontSizeSp?: number;
  bold?: boolean;
  /** Text scales (e.g. 1.0, 1.3, 2.0) at which this text was clipped. */
  clippedAtScales?: number[];
  /** The widget truncates with an ellipsis by design (maxLines + TextOverflow.ellipsis declared in the spec). */
  ellipsisByDesign?: boolean;
};

export type A11yInput = {route: string | null; step: number; nodes: A11yNode[]; requiredTextScale?: number; minTargetDp?: number};

function parseColor(hex: string): [number, number, number, number] | undefined {
  const h = hex.trim().replace(/^#/, '');
  const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  if (!/^[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(full)) return undefined;
  const n = (i: number) => parseInt(full.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), full.length === 8 ? n(6) / 255 : 1];
}

/** WCAG relative luminance of an sRGB colour (0..255 channels). */
export function relativeLuminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => { const s = c / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio (1..21) of foreground over background; alpha in `fg` is composited over `bg`. */
export function contrastRatio(fg: string, bg: string): number | undefined {
  const f = parseColor(fg), b = parseColor(bg);
  if (!f || !b) return undefined;
  const a = f[3];
  const over: [number, number, number] = [0, 1, 2].map(i => f[i] * a + b[i] * (1 - a)) as [number, number, number];
  const l1 = relativeLuminance(over), l2 = relativeLuminance([b[0], b[1], b[2]]);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** WCAG "large text": at least 18 pt (24 px) or 14 pt (18.66 px) bold. Flutter sp ≈ logical px. */
const isLarge = (n: A11yNode) => (n.fontSizeSp ?? 14) >= 24 || (!!n.bold && (n.fontSizeSp ?? 14) >= 18.66);
const size = (r: Rect) => ({w: r.right - r.left, h: r.bottom - r.top});

/** D-42: a size within this many dp of the minimum is measurement noise (rounding, borders), not a finding. */
export const TARGET_TOLERANCE_DP = 2;

type Example = {text: string; rank: number};
/** The three examples that rank lowest (smallest target, lowest contrast, smallest scale), joined. */
const examples = (xs: Example[]) => [...xs].sort((a, b) => a.rank - b.rank).slice(0, 3).map(x => x.text).join(', ');
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * Accessibility findings. D-42 (owner, 2026-12-06): touch-target, contrast and clipped-text problems are reported once
 * per screen route with a count and up to three examples, never once per control, and never with user content (a
 * label is shown only when it is plain app chrome, otherwise the control's role). Unlabelled controls are grouped the
 * same way (count by role, no coordinates). Touch targets and unlabelled controls are low severity, and
 * a size within `TARGET_TOLERANCE_DP` of the minimum is not a finding.
 */
export function detectAccessibility(input: A11yInput): CheckFinding[] {
  const {route, step} = input;
  const minDp = input.minTargetDp ?? 48, scale = input.requiredTextScale ?? 1.3;
  const where = routeShape(route);
  const out: CheckFinding[] = [];
  const small: Example[] = [], lowContrast: (Example & {need: number})[] = [], clipped: Example[] = [];
  const unlabeled = new Map<string, number>();
  for (const n of input.nodes) {
    const enabled = n.enabled !== false;
    const who = controlShort(n.label, n.role);
    if (n.fg && n.bg && enabled && n.label.trim() && n.role !== 'image') {
      const ratio = contrastRatio(n.fg, n.bg);
      const need = isLarge(n) ? 3 : 4.5;
      if (ratio !== undefined && ratio < need) lowContrast.push({text: `${who} ${ratio.toFixed(2)}:1`, rank: ratio, need});
    }
    if (n.interactive && enabled) {
      const s = size(n.hitRectDp ?? n.rectDp);
      const floor = minDp - TARGET_TOLERANCE_DP;
      if (s.w < floor || s.h < floor) small.push({text: `${who} ${Math.round(s.w)}×${Math.round(s.h)} dp`, rank: Math.min(s.w, s.h)});
      if (!n.label.trim() && !n.decorative) { const noun = roleNoun(n.role); unlabeled.set(noun, (unlabeled.get(noun) ?? 0) + 1); }
    }
    const clippedAt = (n.clippedAtScales ?? []).filter(s => s >= 1 && s <= scale + 1e-9);
    if (clippedAt.length && !n.ellipsisByDesign) clipped.push({text: `${who} at ${Math.min(...clippedAt)}×`, rank: Math.min(...clippedAt)});
  }
  if (small.length) {
    out.push(finding(ACCESSIBILITY, 'target-size', 'low',
      `${plural(small.length, 'tappable control')} on ${where} measured under ${minDp}×${minDp} dp (e.g. ${examples(small)})`, route, step));
  }
  if (unlabeled.size) {
    // D-42 (2026-12-06): one finding per route, never per control and never with coordinates (11 per-control P1s on one
    // /profile run were noise). Examples are counts by role, most frequent first.
    const total = [...unlabeled.values()].reduce((a, b) => a + b, 0);
    const byRole = [...unlabeled].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([noun, k]) => plural(k, noun)).join(', ');
    out.push(finding(ACCESSIBILITY, 'unlabeled-control', 'low',
      `${plural(total, 'tappable control')} on ${where} ${total === 1 ? 'has' : 'have'} no accessible label (e.g. ${byRole})`, route, step));
  }
  if (lowContrast.length) {
    out.push(finding(ACCESSIBILITY, 'contrast', 'medium',
      `${plural(lowContrast.length, 'text element')} on ${where} measured below the WCAG contrast minimum of ${Math.max(...lowContrast.map(c => c.need))}:1 (e.g. ${examples(lowContrast)})`, route, step));
  }
  if (clipped.length) {
    out.push(finding(ACCESSIBILITY, 'clipped-at-scale', 'medium',
      `${plural(clipped.length, 'text element')} on ${where} clipped at or below the required ${scale}× text scale (e.g. ${examples(clipped)})`, route, step));
  }
  return dedupe(out);
}

export const accessibilityFamily: CheckFamily<A11yInput> = {
  n: 5, family: ACCESSIBILITY, title: 'Accessibility',
  analyze: detectAccessibility,
  // Streaming: the driver's actionable controls give labels and (when known) logical sizes; colours and text-scale
  // probes come from the bridge's semantics pass and go through `analyze`.
  createCheck: () => {
    const seen = new Set<string>();
    return {
      family: ACCESSIBILITY,
      onObservation(obs, step) {
        const nodes: A11yNode[] = obs.actions.map(a => ({
          // A synthesized `kind@(x,y)` label is no label (W11: `unlabeled`).
          label: a.unlabeled ? '' : a.label || a.hint || '',
          role: a.kind === 'textField' ? 'textField' : a.kind === 'checkbox' ? 'checkbox' : 'button',
          interactive: true,
          enabled: a.enabled,
          // Without a logical size the box unit is unknown: report labels only, never a size.
          rectDp: a.logicalSize ? {left: a.box.left, top: a.box.top, right: a.box.left + a.logicalSize.width, bottom: a.box.top + a.logicalSize.height} : {left: 0, top: 0, right: 1e6, bottom: 1e6},
        }));
        const found = detectAccessibility({route: obs.route, step, nodes}).filter(f => !seen.has(f.signature));
        for (const f of found) seen.add(f.signature);
        return found;
      },
    };
  },
};

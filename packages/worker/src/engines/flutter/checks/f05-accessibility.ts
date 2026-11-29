/**
 * Family 5 — accessibility: contrast (WCAG 2.x relative-luminance formula), touch target size (< 48 dp), unlabeled
 * controls, and text clipped at 1.3× text scale.
 * Plants: a 30 dp target; an unlabeled icon button; low-contrast body text; text clipped at 1.3×.
 * Decoys: a 30 dp icon whose hit area is 48 dp; disabled controls (WCAG exempts inactive components from contrast);
 * decorative images without a label; text clipped only at 2.0× (beyond the required scale); ellipsis by design.
 */
import type {CheckFinding} from '../explore-driver.ts';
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

export function detectAccessibility(input: A11yInput): CheckFinding[] {
  const {route, step} = input;
  const minDp = input.minTargetDp ?? 48, scale = input.requiredTextScale ?? 1.3;
  const out: CheckFinding[] = [];
  for (const n of input.nodes) {
    const name = n.label.trim() || n.role;
    const enabled = n.enabled !== false;
    if (n.fg && n.bg && enabled && n.label.trim() && n.role !== 'image') {
      const ratio = contrastRatio(n.fg, n.bg);
      const need = isLarge(n) ? 3 : 4.5;
      if (ratio !== undefined && ratio < need) {
        out.push(finding(ACCESSIBILITY, 'contrast', 'medium', `"${name.slice(0, 40)}" contrast ${ratio.toFixed(2)}:1 is below ${need}:1`, route, step, name));
      }
    }
    if (n.interactive && enabled) {
      const s = size(n.hitRectDp ?? n.rectDp);
      if (s.w < minDp || s.h < minDp) {
        out.push(finding(ACCESSIBILITY, 'target-size', 'medium', `${n.role} "${name.slice(0, 40)}" touch target ${Math.round(s.w)}×${Math.round(s.h)} dp is below ${minDp} dp`, route, step, name));
      }
      if (!n.label.trim() && !n.decorative) {
        out.push(finding(ACCESSIBILITY, 'unlabeled-control', 'high', `${n.role} at [${Math.round(n.rectDp.left)},${Math.round(n.rectDp.top)}] has no accessible label`, route, step, n.role));
      }
    }
    const clippedAt = (n.clippedAtScales ?? []).filter(s => s >= 1 && s <= scale + 1e-9);
    if (clippedAt.length && !n.ellipsisByDesign) {
      out.push(finding(ACCESSIBILITY, 'clipped-at-scale', 'medium', `"${name.slice(0, 40)}" is clipped at ${Math.min(...clippedAt)}× text scale (required ${scale}×)`, route, step, name));
    }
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
          label: a.label || a.hint || '',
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

import type {Page} from 'playwright';
import {redactText} from '../../shared/redact.ts';

/** Developer / configuration text that must never be shown to end users. */
export const TEXT_LEAK_PATTERNS: RegExp[] = [
  /\b(?:VITE|REACT_APP|NEXT_PUBLIC)_[A-Z0-9_]+\b/,
  /\bprocess\.env\b/,
  /environment variable/i,
  /\[object Object\]/,
  /Traceback \(most recent call last\)/,
  /\bat \S+ \(\S+:\d+:\d+\)/,
];

/** Distinct leaks in visible text, each as a ≤160 char redacted snippet; matches inside an earlier snippet are merged. */
export function findTextLeaks(text: string): string[] {
  const hits = TEXT_LEAK_PATTERNS.map(re => re.exec(text)).filter((m): m is RegExpExecArray => !!m).sort((a, b) => a.index - b.index);
  const out: string[] = [];
  let until = -1;
  for (const m of hits) {
    if (m.index < until) continue;
    // Prefer the whole text line holding the match; fall back to a window around it for very long lines.
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    const lineEnd = text.indexOf('\n', m.index);
    const line = text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
    const start = line.length <= 160 ? lineStart : Math.max(0, m.index - 40);
    until = line.length <= 160 ? lineStart + line.length : start + 160;
    out.push(redactText(text.slice(start, until).replace(/\s+/g, ' ').trim()).slice(0, 160));
  }
  return out;
}

export type OracleFinding = {defectClass: 'technical-error-shown' | 'overlay-covers-heading'; signature: string; title: string};

/** In-page scan: visible text (no script/code/pre/hidden) and absolutely positioned overlays covering a heading. */
async function scan(page: Page) {
  return page.evaluate(() => {
    // tsx (esbuild keepNames) wraps named helpers in __name(); the page has no such function.
    (globalThis as any).__name ??= (f: unknown) => f;
    const visible = (el: Element) => {
      const f = (el as any).checkVisibility;
      if (typeof f === "function") return Boolean(f.call(el, {checkOpacity: true, checkVisibilityCSS: true}));
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0;
    };
    if (scrollY !== 0) scrollTo(0, 0);
    // Visible text, skipping non-user content.
    const parts: string[] = [];
    const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
    const cache = new Map<Element, boolean>();
    for (let n = walker.nextNode(), seen = 0; n && seen < 20000; n = walker.nextNode()) {
      const el = n.parentElement;
      const t = (n.textContent ?? '').trim();
      if (!el || !t) continue;
      if (el.closest('script,style,noscript,template,code,pre,textarea')) continue;
      let ok = cache.get(el);
      if (ok === undefined) (ok = visible(el)), cache.set(el, ok);
      if (ok) (parts.push(t), (seen += t.length));
    }
    // Overlays covering headings.
    const OVERLAY_OK = '[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[role=tooltip],[aria-modal=true],dialog[open]';
    const headings = [...document.querySelectorAll('h1,h2,h3,[role=heading]')].filter(h => {
      if (h.getAttribute('role') === 'heading' && Number(h.getAttribute('aria-level') ?? 2) > 3) return false;
      const r = h.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && visible(h);
    }).slice(0, 30);
    const candidates = headings.length ? [...document.querySelectorAll('body *')].slice(0, 3000).filter(el => {
      const pos = getComputedStyle(el).position;
      if (!['fixed', 'absolute', 'sticky'].includes(pos) || el.closest(OVERLAY_OK)) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 40 && r.height >= 20 && ((el as HTMLElement).innerText ?? '').trim() !== '' && visible(el);
    }) : [];
    const overlays: {viewport: string; heading: string; overlay: string}[] = [];
    for (const h of headings) {
      const hr = h.getBoundingClientRect();
      const htext = ((h as HTMLElement).innerText ?? '').trim();
      for (const o of candidates) {
        if (o.contains(h) || h.contains(o)) continue;
        const otext = ((o as HTMLElement).innerText ?? '').trim();
        // The layer behind an open dialog holds the dialog itself; covering the page is what it is for.
        const inner = [...o.querySelectorAll('[role=dialog],[role=alertdialog],[aria-modal=true],dialog[open]')].find(visible);
        if (inner && ((inner as HTMLElement).innerText ?? '').trim() === otext) continue;
        const first = otext.split('\n')[0].trim();
        if (htext.includes(first)) continue;
        const or = o.getBoundingClientRect();
        const w = Math.min(hr.right, or.right) - Math.max(hr.left, or.left);
        const ht = Math.min(hr.bottom, or.bottom) - Math.max(hr.top, or.top);
        if (w <= 0 || ht <= 0 || (w * ht) / (hr.width * hr.height) < 0.4) continue;
        // A menu or buying bar fixed or sticky at the bottom edge, or resting on another such bar, passes over content as it scrolls; it
        // only covers a heading that cannot be scrolled clear of it.
        const stuck = (e: Element) => ['fixed', 'sticky'].includes(getComputedStyle(e).position);
        const atEdge = (r: DOMRect) => r.bottom >= innerHeight - 1;
        const restsOnBar = candidates.some(b => b !== o && !b.contains(o) && !o.contains(b) && stuck(b) && atEdge(b.getBoundingClientRect())
          && b.getBoundingClientRect().height <= innerHeight / 4 && Math.abs(b.getBoundingClientRect().top - or.bottom) <= 12);
        const bottomBar = stuck(o) && or.height <= innerHeight / 4 && (atEdge(or) || (restsOnBar && innerHeight - or.top <= innerHeight / 3));
        if (bottomBar && document.documentElement.scrollHeight - innerHeight >= hr.bottom - or.top) continue;
        // The overlay must really be on top at the middle of the covered area, otherwise the heading is still readable.
        const cx = Math.max(hr.left, or.left) + w / 2, cy = Math.max(hr.top, or.top) + ht / 2;
        const top = document.elementFromPoint(cx, cy);
        if (!top || !o.contains(top)) continue;
        overlays.push({viewport: `${innerWidth}x${innerHeight}`, heading: htext.slice(0, 80), overlay: first.slice(0, 80)});
        break;
      }
    }
    return {text: parts.join('\n'), overlays};
  });
}

/** Run both oracles; returns findings not yet in `seen` (dedupe key: route + viewport + message). */
export async function pageOracleFindings(page: Page, route: string, viewportId: string, seen: Set<string>): Promise<OracleFinding[]> {
  const r = await scan(page).catch(() => undefined);
  if (!r) return [];
  const found: OracleFinding[] = [
    ...findTextLeaks(r.text).map(s => ({defectClass: 'technical-error-shown' as const, signature: s, title: `Technical error text shown to users on ${route} at ${viewportId}: "${s}"`})),
    ...r.overlays.map(o => {
      const heading = redactText(o.heading), overlay = redactText(o.overlay);
      return {defectClass: 'overlay-covers-heading' as const, signature: `"${overlay}" covers heading "${heading}"`, title: `An overlay ("${overlay}") covers the heading "${heading}" on ${route} at ${viewportId} (${o.viewport})`};
    }),
  ];
  return found.filter(f => {
    const key = `${route}\u0000${viewportId}\u0000${f.defectClass}\u0000${f.signature}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

import type {Page} from 'playwright';
import {redactText} from '../../shared/redact.ts';

export type CutOff = {text: string; by: number};

/**
 * Text and controls that end beyond the side edge of a box that hides its overflow, so nobody can scroll to them. The page
 * itself does not get wider then, and the horizontal-overflow check cannot see it.
 * Not counted: anything inside a box that scrolls sideways, text shortened with "…", moved or animated parts (slides, menus
 * parked outside), and content hidden from everybody or meant for screen readers only.
 */
export async function contentCutOff(page: Page): Promise<CutOff[]> {
  const found = await page.evaluate(() => {
    (globalThis as any).__name ??= (f: unknown) => f; // see page-oracles.ts
    const MIN = 4;
    const edge = document.documentElement.clientWidth;
    const styles = new Map<Element, CSSStyleDeclaration>();
    const style = (e: Element) => styles.get(e) ?? (styles.set(e, getComputedStyle(e)), styles.get(e)!);
    /** `own`: the box of `el` itself can hide a part too (text inside it), as opposed to the element as a whole. */
    const cut = (el: Element, box: DOMRect, own: boolean): number => {
      if (box.width < 1 || box.height < 1) return 0;
      let by = 0, shifted = false;
      for (let a: Element | null = el; a; a = a.parentElement) {
        const s = style(a);
        if (a.getAttribute('aria-hidden') === 'true' || s.textOverflow === 'ellipsis' || (s.webkitLineClamp && s.webkitLineClamp !== 'none')) return 0;
        const root = a === document.body || a === document.documentElement;
        const hides = s.overflowX === 'hidden' || s.overflowX === 'clip';
        if (!root && (s.overflowX === 'auto' || s.overflowX === 'scroll')) return 0;
        if (hides && (own || a !== el)) {
          const r = root ? {left: 0, right: edge, width: edge, height: innerHeight} : a.getBoundingClientRect();
          if (r.width <= 2 || r.height <= 2) return 0;
          const over = Math.max(box.right - r.right, r.left - box.left);
          const outside = box.left >= r.right - 1 || box.right <= r.left + 1;
          if (over > MIN && !(outside && shifted)) by = Math.max(by, over);
        }
        if (s.transform !== 'none' || s.translate !== 'none' || s.animationName !== 'none') return by;
        if (s.position === 'fixed') return by;
        if (s.position === 'absolute') shifted = true;
      }
      return by;
    };
    const seen = (el: Element) => (el as any).checkVisibility?.({checkOpacity: true, checkVisibilityCSS: true}) ?? true;
    const out = new Map<string, number>();
    const note = (text: string, by: number) => {
      const t = text.replace(/\s+/g, ' ').trim().slice(0, 80);
      if (t) out.set(t, Math.max(out.get(t) ?? 0, Math.round(by)));
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let n = walker.nextNode(), i = 0; n && i < 5000; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || !n.textContent!.trim() || el.closest('script,style,noscript,template,option')) continue;
      i++;
      range.selectNodeContents(n);
      const by = cut(el, range.getBoundingClientRect(), true);
      if (by && seen(el)) note(n.textContent!, by);
    }
    for (const el of [...document.querySelectorAll('button,a[href],input:not([type=hidden]),select,textarea')].slice(0, 2000)) {
      const by = cut(el, el.getBoundingClientRect(), false);
      if (by && seen(el)) note((el as HTMLElement).innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.tagName.toLowerCase(), by);
    }
    return [...out].map(([text, by]) => ({text, by})).sort((a, b) => b.by - a.by).slice(0, 20);
  });
  return found.map(f => ({...f, text: redactText(f.text)}));
}

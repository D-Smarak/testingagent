import React, {useEffect, useRef, useState} from 'react';

const TECH_EVENT = 'ta-tech-change';
const readTech = () => { try { return localStorage.getItem('ta_tech') === '1'; } catch { return false; } };
/** "Technical details" preference shared by every view; flipping it anywhere updates every open view. */
export function useTechMode(): [boolean, (v: boolean) => void] {
  const [on, setOn] = useState(readTech);
  useEffect(() => {
    const h = () => setOn(readTech());
    window.addEventListener(TECH_EVENT, h);
    return () => window.removeEventListener(TECH_EVENT, h);
  }, []);
  return [on, v => { try { localStorage.setItem('ta_tech', v ? '1' : '0'); } catch { /* ignore */ } setOn(v); window.dispatchEvent(new Event(TECH_EVENT)); }];
}

/** Bottom sheet on phones, centred card on desktop. Close with the button, backdrop or Escape. */
export function Sheet({open, title, onClose, children}: {open: boolean; title: string; onClose: () => void; children: React.ReactNode}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fr-sheet-backdrop" onClick={onClose}>
      <div className="fr-sheet" role="dialog" aria-modal="true" aria-label={title} onClick={e => e.stopPropagation()}>
        <div className="fr-sheet-grab" aria-hidden />
        <div className="fr-sheet-head"><h2>{title}</h2><button type="button" className="fr-btn fr-btn-primary" onClick={onClose}>Done</button></div>
        <div className="fr-sheet-body">{children}</div>
      </div>
    </div>
  );
}

/** Small shared pieces for the friendly views: back link, lazy image, lightbox with arrows, empty state, technical toggle. */

export function BackBar({label = 'Back', title, right}: {label?: string; title?: string; right?: React.ReactNode}) {
  return (
    <div className="fr-backbar">
      <button type="button" className="fr-back" onClick={() => (history.length > 1 ? history.back() : (location.hash = '#Bugs'))} aria-label={label}>
        <span aria-hidden>‹</span> {label}
      </button>
      {title && <div className="fr-backtitle">{title}</div>}
      <div className="fr-backright">{right}</div>
    </div>
  );
}

/** Image that only loads once near the viewport; keeps its box so the page never jumps. */
export function LazyImg({src, alt, className, onClick}: {src?: string | null; alt: string; className?: string; onClick?: () => void}) {
  const ref = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState(false);
  const [bad, setBad] = useState(false);
  useEffect(() => {
    if (!src || !ref.current) return;
    if (typeof IntersectionObserver === 'undefined') { setOn(true); return; }
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { setOn(true); io.disconnect(); } }, {rootMargin: '200px'});
    io.observe(ref.current);
    return () => io.disconnect();
  }, [src]);
  const inner = on && src && !bad ? <img src={src} alt={alt} loading="lazy" decoding="async" onError={() => setBad(true)} /> : <span className="fr-noimg">{src && !bad ? '' : 'No screenshot'}</span>;
  return (
    <div ref={ref} className={`fr-thumb ${className ?? ''}`}>
      {onClick && src && !bad ? <button type="button" className="fr-thumb-btn" onClick={onClick} aria-label={`Enlarge: ${alt}`}>{inner}</button> : inner}
    </div>
  );
}

export type LightboxItem = {url: string; caption: string};

export function GalleryLightbox({items, index, onIndex, onClose}: {items: LightboxItem[]; index: number | null; onIndex: (i: number) => void; onClose: () => void}) {
  useEffect(() => {
    if (index == null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowRight') onIndex(Math.min(items.length - 1, index + 1));
      if (e.key === 'ArrowLeft') onIndex(Math.max(0, index - 1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, items.length, onIndex, onClose]);
  if (index == null || !items[index]) return null;
  const it = items[index];
  return (
    <div className="fr-lightbox" role="dialog" aria-modal="true" aria-label={it.caption} onClick={onClose}>
      <div className="fr-lightbox-inner" onClick={e => e.stopPropagation()}>
        <img src={it.url} alt={it.caption} />
        <div className="fr-lightbox-bar">
          <button type="button" className="fr-btn" disabled={index === 0} onClick={() => onIndex(index - 1)} aria-label="Previous screenshot">‹ Prev</button>
          <span className="fr-lightbox-cap">{it.caption} · {index + 1} of {items.length}</span>
          <button type="button" className="fr-btn" disabled={index === items.length - 1} onClick={() => onIndex(index + 1)} aria-label="Next screenshot">Next ›</button>
          <button type="button" className="fr-btn fr-btn-primary" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

export function Empty({title, body, action}: {title: string; body: string; action?: React.ReactNode}) {
  return <div className="fr-empty"><div className="fr-empty-title">{title}</div><p>{body}</p>{action}</div>;
}

/** Progressive disclosure: technical detail is one tap away and remembered. */
export function TechToggle({children, label = 'Technical details'}: {children: React.ReactNode; label?: string}) {
  const [open, setOpen] = useTechMode();
  return (
    <section className="fr-tech">
      <button type="button" className="fr-tech-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span aria-hidden>{open ? '▾' : '▸'}</span> {label}
      </button>
      {open && <div className="fr-tech-body">{children}</div>}
    </section>
  );
}

export const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'}) : 'Unknown');

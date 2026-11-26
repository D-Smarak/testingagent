import React, {useEffect, useState} from 'react';
import {fmtBytes, humanStatus} from './api.ts';
import {copyText} from './agent-export.ts';
import {IconCheck, IconCopy, IconExternal, IconX} from './icons.tsx';

export function Badge({value, label}: {value?: string | null; label?: string}) {
  const v = String(value ?? 'unknown');
  const cls = v.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  return <span className={'badge badge-' + cls}>{label ?? humanStatus(v)}</span>;
}

export function Severity({value}: {value?: string | null}) {
  const sev = String(value ?? 'P2').toUpperCase();
  return <span className={'sev-pill sev-' + sev}>{sev}</span>;
}

export function CopyButton({
  text,
  label = 'Copy',
  copiedLabel = 'Copied',
  variant = 'secondary',
  size = 'sm',
  icon,
  title,
  onClick,
}: {
  text?: string;
  label?: string;
  copiedLabel?: string;
  variant?: 'primary' | 'secondary' | 'ghost';
  size?: 'xs' | 'sm' | 'md';
  icon?: React.ReactNode;
  title?: string;
  onClick?: () => Promise<string> | string;
}) {
  const [copied, setCopied] = useState(false);
  const handle = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const content = onClick ? await onClick() : text ?? '';
    if (!content) return;
    if (await copyText(content)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };
  return (
    <button
      type="button"
      className={`btn btn-${variant} ${size !== 'md' ? 'btn-' + size : ''}`}
      onClick={handle}
      title={title ?? label}
    >
      {copied ? <IconCheck size={14} /> : icon ?? <IconCopy size={14} />}
      <span>{copied ? copiedLabel : label}</span>
    </button>
  );
}

export function Modal({
  open,
  title,
  subtitle,
  onClose,
  children,
  footer,
  width = 520,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  width?: number;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={title} onClick={onClose}>
      <div className="modal" style={{maxWidth: width}} onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <h2 className="modal-title">{title}</h2>
            {subtitle && <p className="muted small-copy">{subtitle}</p>}
          </div>
          <button type="button" className="btn btn-ghost btn-icon" aria-label="Close modal" onClick={onClose}>
            <IconX size={16} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function Lightbox({src, title, onClose}: {src: string | null; title?: string; onClose: () => void}) {
  useEffect(() => {
    if (!src) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [src, onClose]);
  if (!src) return null;
  return (
    <div className="lightbox-backdrop" role="dialog" aria-modal="true" aria-label={title || 'Screenshot preview'} onClick={onClose}>
      <div className="lightbox-box" onClick={e => e.stopPropagation()}>
        <div className="lightbox-bar">
          <span className="mono">{title || 'Screenshot'}</span>
          <div className="row-gap">
            <a className="btn btn-secondary btn-xs" href={src} target="_blank" rel="noreferrer">
              <IconExternal size={13} /> Open raw
            </a>
            <button type="button" className="btn btn-secondary btn-icon btn-xs" aria-label="Close preview" onClick={onClose}>
              <IconX size={14} />
            </button>
          </div>
        </div>
        <img className="lightbox-img" src={src} alt={title || 'Screenshot preview'} />
      </div>
    </div>
  );
}

/** Artifacts of a run or incident; images open in a clean lightbox and files stay neatly grouped. */
export function Evidence({artifacts}: {artifacts?: any[]}) {
  const [zoom, setZoom] = useState<{url: string; name: string} | null>(null);
  if (!artifacts?.length) return <EmptyState title="No evidence files stored" body="Screenshots, logs, and exported tests appear here once captured." />;
  const images = artifacts.filter(a => (a.mime?.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(String(a.name ?? ''))) && (!a.status || a.status === 'available'));
  const files = artifacts.filter(a => !images.includes(a));
  return (
    <div className="stack">
      {images.length > 0 && (
        <div>
          <div className="eyebrow">Screenshots ({images.length})</div>
          <div className="evidence-grid">
            {images.map(a => {
              const url = a.url || '/api/v1/artifacts/' + a.id;
              return (
                <div key={a.id} className="evidence-tile">
                  <button type="button" className="evidence-thumb-btn" onClick={() => setZoom({url, name: a.name})}>
                    <img src={url} alt={a.name} loading="lazy" />
                  </button>
                  <div className="evidence-meta">
                    <span className="mono truncate" title={a.name}>{a.name}</span>
                    <small className="muted">{fmtBytes(Number(a.size))}</small>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {files.length > 0 && (
        <div>
          <div className="eyebrow">Logs &amp; Reports ({files.length})</div>
          <div className="list-stack">
            {files.map(a => {
              const url = a.url || '/api/v1/artifacts/' + a.id;
              return (
                <div key={a.id} className="list-row">
                  <div className="min-w-0">
                    <a href={url} target="_blank" rel="noreferrer" className="mono link-text">
                      {a.name}
                    </a>
                    <div className="small-copy muted">
                      {a.mime || 'file'} · {fmtBytes(Number(a.size))}
                      {a.pruned_at ? ' · pruned by retention' : ''}
                    </div>
                  </div>
                  <a href={url} target="_blank" rel="noreferrer" className="btn btn-ghost btn-xs">
                    <IconExternal size={13} /> Open
                  </a>
                </div>
              );
            })}
          </div>
        </div>
      )}
      <Lightbox src={zoom?.url ?? null} title={zoom?.name} onClose={() => setZoom(null)} />
    </div>
  );
}

export function EmptyState({
  title,
  body,
  action,
  icon,
}: {
  title: string;
  body?: string;
  action?: React.ReactNode;
  icon?: React.ReactNode;
}) {
  return (
    <div className="empty-state">
      {icon && <div className="empty-icon">{icon}</div>}
      <div className="empty-title">{title}</div>
      {body && <p className="empty-body">{body}</p>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

export function StatCard({
  label,
  value,
  meta,
  tone,
  onClick,
}: {
  label: string;
  value: React.ReactNode;
  meta?: React.ReactNode;
  tone?: 'default' | 'ok' | 'warn' | 'bad' | 'info';
  onClick?: () => void;
}) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      className={`stat-card ${tone && tone !== 'default' ? 'stat-' + tone : ''} ${onClick ? 'stat-clickable' : ''}`}
      onClick={onClick}
    >
      <span className="stat-label">{label}</span>
      <strong className="stat-value">{value}</strong>
      {meta && <span className="stat-meta">{meta}</span>}
    </Tag>
  );
}

export function ProgressBar({pct, tone = 'info'}: {pct: number; tone?: 'ok' | 'warn' | 'bad' | 'info'}) {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(pct) ? pct : 0));
  return (
    <div className="meter" role="progressbar" aria-valuenow={Math.round(clamped)} aria-valuemin={0} aria-valuemax={100}>
      <div className={'meter-fill ' + tone} style={{width: `${clamped}%`}} />
    </div>
  );
}

/** Horizontal scroll container so wide tables never break mobile layout. */
export function Scroll({children}: {children: React.ReactNode}) {
  return <div className="table-wrap">{children}</div>;
}

import React from 'react';

export function Badge({value}: {value: string}) {
  return <span className={'badge ' + value}>{value}</span>;
}

export function Severity({value}: {value?: string | null}) {
  return <span className={'sev sev-' + (value ?? 'P2')}>{value ?? 'P2'}</span>;
}

/** Artifacts of a run or incident; images inline (served with a sandboxing CSP by the coordinator). */
export function Evidence({artifacts}: {artifacts?: any[]}) {
  if (!artifacts?.length) return <p className="muted">No evidence stored.</p>;
  return (
    <div className="evidence">
      {artifacts.map(a => (
        <article key={a.id}>
          <a href={'/api/v1/artifacts/' + a.id} target="_blank" rel="noreferrer">
            {a.mime?.startsWith('image/') && a.status === 'available' ? <img src={'/api/v1/artifacts/' + a.id} alt={a.name} loading="lazy" /> : <span>↗ {a.name}</span>}
          </a>
          <small>{a.name} · {a.status}{a.pruned_at ? ' (pruned by retention)' : ''} · {a.size} bytes</small>
        </article>
      ))}
    </div>
  );
}

/** Horizontal scroll container so wide tables never break the page on a phone. */
export function Scroll({children}: {children: React.ReactNode}) {
  return <div className="scroll">{children}</div>;
}

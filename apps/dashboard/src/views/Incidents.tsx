import React, {useState} from 'react';
import {Badge, Severity} from '../components.tsx';

export function Incidents({data, open, action, api}: {data: any; open: (id: string) => void; action: (fn: () => Promise<any>) => void; api: (u: string, b?: unknown) => Promise<any>}) {
  const [severity, setSeverity] = useState('all');
  const [showClosed, setShowClosed] = useState(false);
  const list = data.incidents.filter((i: any) => (showClosed || !['resolved', 'dismissed'].includes(i.status)) && (severity === 'all' || i.severity === severity));
  return (
    <section>
      <h1>Incidents</h1>
      <div className="filters">
        <label>Severity <select value={severity} onChange={e => setSeverity(e.target.value)}>{['all', 'P0', 'P1', 'P2', 'P3'].map(s => <option key={s}>{s}</option>)}</select></label>
        <label><input type="checkbox" checked={showClosed} onChange={e => setShowClosed(e.target.checked)} /> Include resolved and dismissed</label>
      </div>
      {list.map((i: any) => (
        <article className="row" key={i.id}>
          <div>
            <Severity value={i.severity} /> <button className="link" onClick={() => open(i.id)}>{i.title}</button>
            <p><Badge value={i.status} /> · {i.surface ?? 'legacy'} · {i.location ?? ''} · {i.device_profile ?? ''} · ×{i.occurrence_count ?? 1} · {new Date(i.updated_at).toLocaleString()}</p>
          </div>
          {!['resolved', 'dismissed'].includes(i.status) && (
            <button onClick={() => {
              const reason = prompt('Why is this a false positive or accepted risk? (at least 10 characters, audited)');
              if (reason) action(() => api('/incidents/' + i.id + '/dismiss', {reason}));
            }}>Dismiss…</button>
          )}
        </article>
      ))}
      {!list.length && <p>No incidents match.</p>}
    </section>
  );
}

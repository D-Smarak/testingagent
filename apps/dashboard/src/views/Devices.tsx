import React from 'react';
import {Badge} from '../components.tsx';

export function Devices({data, action, api}: {data: any; action: (fn: () => Promise<any>) => void; api: (u: string, b?: unknown) => Promise<any>}) {
  return (
    <section>
      <h1>Devices and workers</h1>
      {data.devices.map((d: any) => (
        <article key={d.id}>
          <h2>{d.kind === 'emulator' ? (d.avd_name ?? 'emulator') + ' · ' + d.id : d.info.description || d.id}</h2>
          <p><Badge value={Date.now() - new Date(d.last_seen).getTime() < 60000 && d.info.status === 'connected' ? 'connected' : 'disconnected'} /> · {d.kind}</p>
          <p>Granted packages: {(d.grants || []).join(', ') || 'none'}</p>
        </article>
      ))}
      <h2>Workers</h2>
      {data.workers.map((w: any) => (
        <article className="row" key={w.id}>
          <div>{w.name}<p>{w.capabilities.lanes ? 'lanes ' + w.capabilities.lanes.join(' + ') + ' · ' : ''}{w.capabilities.engines?.length ?? 0} engines · {w.revoked ? 'revoked' : new Date(w.last_seen).toLocaleString()}</p></div>
          <button onClick={() => action(() => api('/workers/' + w.id + '/revoke', {}))}>Revoke</button>
        </article>
      ))}
    </section>
  );
}

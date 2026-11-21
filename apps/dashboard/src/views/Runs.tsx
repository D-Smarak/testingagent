import React from 'react';
import {Badge, Scroll} from '../components.tsx';

export function Runs({data, open, action, api}: {data: any; open: (id: string) => void; action: (fn: () => Promise<any>) => void; api: (u: string, b?: unknown) => Promise<any>}) {
  return (
    <section>
      <h1>Runs</h1>
      <p>The latest 100 jobs. Original evidence stays attached to each attempt; scheduled runs show their schedule.</p>
      <Scroll>
        <table>
          <thead><tr><th>Run</th><th>Engine</th><th>Lane</th><th>Status</th><th>Result</th><th /></tr></thead>
          <tbody>
            {data.jobs.map((j: any) => (
              <tr key={j.id}>
                <td><button className="link" onClick={() => open(j.id)}>{j.id.slice(0, 8)}</button><br /><small>{j.input?.scheduled?.schedule ?? 'manual'}</small></td>
                <td>{j.engine}</td>
                <td>{j.lane ?? '—'}</td>
                <td><Badge value={j.status} /></td>
                <td>{j.result?.summary || 'Awaiting execution'}</td>
                <td>{['queued', 'running'].includes(j.status) && <button onClick={() => action(() => api('/jobs/' + j.id + '/cancel', {}))}>Cancel</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroll>
      {!data.jobs.length && <p>No runs yet. Register a project and start a test.</p>}
    </section>
  );
}

import {v2Projects} from '../api.ts';
import React, {useEffect, useState} from 'react';
import {ago} from '../api.ts';
import {Scroll} from '../components.tsx';

/** What the scheduler has visited and when; stale locations are what coverage-guided smoke runs pick next. */
export function Coverage({data, api}: {data: any; api: (u: string) => Promise<any>}) {
  const v2 = v2Projects(data.projects);
  const [project, setProject] = useState(v2[0]?.name ?? '');
  const [rows, setRows] = useState<any[] | null>(null);
  useEffect(() => {
    if (project) api('/projects/' + encodeURIComponent(project) + '/coverage').then(setRows).catch(() => setRows([]));
  }, [project]);
  const seeds: string[] = (data.projects.find((p: any) => p.name === project)?.config?.targets ?? []).flatMap((t: any) => t.routeSeeds ?? []);
  const never = seeds.filter(s => !rows?.some(r => r.surface === 'web' && r.location === s));
  return (
    <section>
      <h1>Coverage</h1>
      <label>Project <select value={project} onChange={e => setProject(e.target.value)}>{v2.map((p: any) => <option key={p.id}>{p.name}</option>)}</select></label>
      {never.length > 0 && <p className="banner">{never.length} seeded route(s) never reached: {never.slice(0, 12).join(', ')}{never.length > 12 ? '…' : ''}</p>}
      <Scroll>
        <table>
          <thead><tr><th>Surface</th><th>Location</th><th>Profiles</th><th>Visits</th><th>Last visited</th></tr></thead>
          <tbody>{(rows ?? []).map(r => (
            <tr key={r.surface + r.location} className={Date.now() - new Date(r.last_visited).getTime() > 86400_000 ? 'stale' : ''}>
              <td>{r.surface}</td><td><code>{r.location}</code>{r.explorer ? ' · explorer' : ''}</td><td>{r.profiles}</td><td>{r.visits}</td><td>{ago(r.last_visited)}</td>
            </tr>
          ))}</tbody>
        </table>
      </Scroll>
    </section>
  );
}

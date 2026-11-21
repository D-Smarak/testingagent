import {v2Projects} from '../api.ts';
import React, {useEffect, useState} from 'react';
import {Scroll} from '../components.tsx';

/** Routes/screens × device profiles, latest status per cell; click a cell for its screenshot and run. */
export function Matrix({data, api, open}: {data: any; api: (u: string) => Promise<any>; open: (id: string) => void}) {
  const v2 = v2Projects(data.projects);
  const [project, setProject] = useState(v2[0]?.name ?? '');
  const [surface, setSurface] = useState('web');
  const [matrix, setMatrix] = useState<any>(null);
  const [cell, setCell] = useState<any>(null);
  useEffect(() => {
    if (!project) return;
    setMatrix(null);
    setCell(null);
    api(`/projects/${encodeURIComponent(project)}/matrix?surface=${surface}`).then(setMatrix).catch(() => setMatrix({locations: [], profiles: [], cells: []}));
  }, [project, surface]);
  const at = (l: string, p: string) => matrix?.cells.find((c: any) => c.location === l && c.profile === p);
  return (
    <section>
      <h1>Device matrix</h1>
      <div className="filters">
        <label>Project <select value={project} onChange={e => setProject(e.target.value)}>{v2.map((p: any) => <option key={p.id}>{p.name}</option>)}</select></label>
        <label>Surface <select value={surface} onChange={e => setSurface(e.target.value)}>{['web', 'flutter', 'android'].map(s => <option key={s}>{s}</option>)}</select></label>
        <span className="legend"><i className="cell ok" /> passed <i className="cell bad" /> failed <i className="cell blocked" /> blocked <i className="cell none" /> not run (7 days)</span>
      </div>
      {!matrix ? <p>Loading…</p> : !matrix.cells.length ? <p>No probes in the last 7 days.</p> : (
        <Scroll>
          <table className="matrix">
            <thead><tr><th>Location</th>{matrix.profiles.map((p: string) => <th key={p} title={p}>{p}</th>)}</tr></thead>
            <tbody>{matrix.locations.map((l: string) => (
              <tr key={l}><td><code>{l}</code></td>{matrix.profiles.map((p: string) => {
                const c = at(l, p);
                const cls = !c ? 'none' : c.failed ? 'bad' : c.blocked && !c.passed ? 'blocked' : 'ok';
                return <td key={p}><button className={'cell ' + cls} title={c ? `${c.passed} passed, ${c.failed} failed${c.classes.length ? ': ' + c.classes.join(', ') : ''}` : 'not run'} onClick={() => c && setCell(c)} aria-label={`${l} ${p} ${cls}`} /></td>;
              })}</tr>
            ))}</tbody>
          </table>
        </Scroll>
      )}
      {cell && (
        <article>
          <h2>{cell.location} · {cell.profile}</h2>
          <p>{cell.passed} passed · {cell.failed} failed{cell.classes.length ? ' (' + cell.classes.join(', ') + ')' : ''} · <button className="link" onClick={() => open(cell.job_id)}>run {cell.job_id.slice(0, 8)}</button></p>
          {cell.screenshotId ? <img className="shot" src={'/api/v1/artifacts/' + cell.screenshotId} alt={`Screenshot of ${cell.location} at ${cell.profile}`} /> : <p className="muted">No screenshot stored for this run.</p>}
        </article>
      )}
    </section>
  );
}

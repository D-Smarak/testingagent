import React, {useEffect, useMemo, useState} from 'react';
import {api} from '../api.ts';
import {Empty, GalleryLightbox, LazyImg, when} from '../friendly.tsx';
import {groupShotsByScreen, routeFromShotName, screenName, type Shot} from '../plain.ts';

/** Pictures collected by tests, grouped by screen. Loads a few runs at a time (fast on phones); tap a picture to enlarge. */

const SHOT_ENGINES = new Set(['mobile-explore', 'mobile-flow', 'web', 'ux-review', 'session-mobile', 'session-web']);
const BATCH = 5;

export function shotsFromReplay(replay: any, jobId: string, at?: string): Shot[] {
  const byId = new Map<string, string>();
  for (const s of replay?.alignedSteps ?? []) {
    const id = s.afterShot?.artifact?.id ?? s.beforeShot?.artifact?.id;
    if (id && !byId.has(id)) byId.set(id, s.toRoute ?? s.fromRoute);
  }
  const known = [...new Set([...byId.values()].filter(Boolean))] as string[];
  return (replay?.screenshots ?? []).map((s: any) => ({id: s.id, name: s.name, jobId, at, route: byId.get(s.id) ?? routeFromShotName(s.name, known)}));
}

export function Gallery({data, projectName}: {data: any; projectName: string}) {
  const project = (data.projects ?? []).find((p: any) => p.name === projectName);
  const jobs: any[] = useMemo(() => (data.jobs ?? []).filter((j: any) => (!project || j.project_id === project.id) && SHOT_ENGINES.has(j.engine) && !['queued'].includes(j.status)), [data.jobs, project?.id]);
  const [loaded, setLoaded] = useState(0);
  const [shots, setShots] = useState<Shot[]>([]);
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');
  const [zoom, setZoom] = useState<number | null>(null);

  const more = async (from: number) => {
    setBusy(true);
    const batch = jobs.slice(from, from + BATCH);
    const got = await Promise.all(batch.map(j => api(`/jobs/${j.id}/replay`).then(r => shotsFromReplay(r, j.id, j.created_at)).catch(() => [] as Shot[])));
    setShots(s => [...s, ...got.flat()]);
    setLoaded(from + batch.length);
    setBusy(false);
  };
  useEffect(() => { setShots([]); setLoaded(0); if (jobs.length) void more(0); }, [project?.id, jobs.length]);

  const groups = useMemo(() => groupShotsByScreen(shots).filter(g => !q || g.label.toLowerCase().includes(q.toLowerCase())), [shots, q]);
  const flat = useMemo(() => groups.flatMap(g => g.shots.map(s => ({url: `/api/v1/artifacts/${s.id}`, caption: `${g.label} · ${when(s.at)}`}))), [groups]);
  const offset = (gi: number) => groups.slice(0, gi).reduce((n, g) => n + g.shots.length, 0);

  return (
    <div className="fr-page">
      <header className="fr-head"><div><h1 className="fr-h1">Screens</h1><p className="fr-sub">Every screen the testers captured, grouped by where it is in the app.</p></div></header>
      <div className="fr-filters"><input className="fr-input" type="search" placeholder="Search screens" aria-label="Search screens" value={q} onChange={e => setQ(e.target.value)} /></div>
      {!jobs.length && <Empty title="No pictures yet" body="Run an exploration test and the screenshots it takes will be collected here." action={<a className="fr-btn fr-btn-primary" href="#New">Start a test</a>} />}
      {groups.map((g, gi) => (
        <section key={g.route} className="fr-group">
          <h2 className="fr-h2">{g.label} <span className="fr-count">{g.shots.length}</span></h2>
          <div className="fr-shotgrid">
            {g.shots.slice(0, 24).map((s, i) => <LazyImg key={s.id} src={`/api/v1/artifacts/${s.id}`} alt={`${g.label}, ${when(s.at)}`} onClick={() => setZoom(offset(gi) + i)} />)}
          </div>
          {g.shots.length > 24 && <p className="fr-muted">Showing the 24 newest of {g.shots.length}.</p>}
        </section>
      ))}
      {jobs.length > 0 && !groups.length && !busy && <Empty title="Nothing found" body="No pictures in the runs loaded so far." />}
      {busy && <p className="fr-muted" role="status">Loading pictures…</p>}
      {loaded < jobs.length && !busy && <div className="fr-pager"><button type="button" className="fr-btn" onClick={() => void more(loaded)}>Load pictures from older runs</button></div>}
      <GalleryLightbox items={flat} index={zoom} onIndex={setZoom} onClose={() => setZoom(null)} />
    </div>
  );
}

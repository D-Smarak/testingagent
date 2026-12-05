import React, {useMemo, useState} from 'react';
import {fmtBytes} from '../api.ts';
import {GalleryLightbox, LazyImg, useTechMode} from '../friendly.tsx';
import {runFiles, runShots} from '../plain.ts';

/** Every picture and file a run uploaded. Pictures for everyone (run order, tap to enlarge); logs and data only with Technical details on. Same-origin, signed-in routes only. */
export function RunEvidence({job}: {job: any}) {
  const [tech] = useTechMode();
  const [zoom, setZoom] = useState<number | null>(null);
  const arts: any[] = job.artifacts ?? [];
  const shots = useMemo(() => runShots(arts, job.result?.details?.capturedScreens ?? job.result?.capturedScreens), [arts, job.result]);
  const {files, unavailable} = useMemo(() => runFiles(arts), [arts]);
  const others = files.filter(f => f.kind !== 'picture');
  const items = shots.map(s => ({url: `/api/v1/artifacts/${s.id}`, caption: s.caption}));
  const running = ['queued', 'running'].includes(job.status);
  if (!shots.length && !(tech && files.length)) return running ? <section><h2 className="fr-h2">Pictures</h2><p className="fr-muted">No pictures uploaded yet.</p></section> : null;
  return (
    <>
      {shots.length > 0 && (
        <section aria-label="Pictures from this run">
          <h2 className="fr-h2">Pictures from this run <span className="fr-count">{shots.length}</span></h2>
          <ol className="fr-runshots">
            {shots.map((s, i) => (
              <li key={s.id}>
                <LazyImg src={`/api/v1/artifacts/${s.id}`} alt={s.caption} onClick={() => setZoom(i)} />
                <span className="fr-runshot-cap">{s.caption}</span>
              </li>
            ))}
          </ol>
          <p className="fr-muted">In the order they were taken. Tap a picture to enlarge it.</p>
        </section>
      )}
      {tech && files.length > 0 && (
        <section aria-label="Run files">
          <h2 className="fr-h2">Run files <span className="fr-count">{files.length}</span></h2>
          {unavailable > 0 && <p className="fr-muted">{unavailable} more file{unavailable === 1 ? '' : 's'} did not finish uploading.</p>}
          <ul className="fr-files">
            {others.map(f => (
              <li key={f.id}><a href={`/api/v1/artifacts/${f.id}`} target="_blank" rel="noopener noreferrer" download={f.name}>{f.name}</a><span className="fr-muted">{f.kindLabel} · {fmtBytes(f.size)}</span></li>
            ))}
            {shots.map(s => <li key={s.id}><a href={`/api/v1/artifacts/${s.id}`} target="_blank" rel="noopener noreferrer" download={s.name}>{s.name}</a><span className="fr-muted">Picture · {fmtBytes(s.size)}</span></li>)}
          </ul>
        </section>
      )}
      <GalleryLightbox items={items} index={zoom} onIndex={setZoom} onClose={() => setZoom(null)} />
    </>
  );
}

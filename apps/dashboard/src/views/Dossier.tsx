import {v2Projects} from '../api.ts';
import React, {useEffect, useState} from 'react';
import {Severity} from '../components.tsx';

/** Bug Dossier: severity-ranked open findings with grounded diagnoses (citations verified against the real files). */
export function Dossier({data, api}: {data: any; api: (u: string) => Promise<any>}) {
  const v2 = v2Projects(data.projects);
  const [project, setProject] = useState(v2[0]?.name ?? '');
  const [dossier, setDossier] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!project) return;
    setDossier(null);
    api('/projects/' + encodeURIComponent(project) + '/dossier?format=json').then(setDossier).catch(e => setError(String(e.message)));
  }, [project]);
  return (
    <section>
      <h1>Bug Dossier</h1>
      <div className="filters">
        <label>Project <select value={project} onChange={e => setProject(e.target.value)}>{v2.map((p: any) => <option key={p.id}>{p.name}</option>)}</select></label>
        {project && <a href={'/api/v1/projects/' + encodeURIComponent(project) + '/dossier?format=html'} target="_blank" rel="noreferrer">Self-contained HTML</a>}
        {project && <a href={'/api/v1/projects/' + encodeURIComponent(project) + '/dossier?format=sarif'} target="_blank" rel="noreferrer">SARIF</a>}
      </div>
      {error && <p className="error">{error}</p>}
      {!dossier ? <p>Loading…</p> : (
        <>
          <p className="banner">Scope: {dossier.scope.environments.map((e: any) => `${e.name} (${e.kind})`).join(', ')} · production execution {dossier.scope.productionExecution ? 'ENABLED' : 'disabled'} · {dossier.incidents.length} open · {dossier.dismissed.count} dismissed · {dossier.resolvedLast30Days} resolved in 30 days</p>
          {dossier.incidents.slice(0, 200).map((i: any) => (
            <details key={i.id} className="inc" open={i.severity === 'P0'}>
              <summary><Severity value={i.severity} /> {i.title} <small>{i.surface} · {i.deviceProfile} · ×{i.occurrences}{i.diagnosis ? ' · diagnosis: ' + i.diagnosis.status : ''}</small></summary>
              <p><code>{i.location}</code> · {i.defectClass} · run <code>{i.correlationId?.slice(0, 8)}</code> ({i.engine})</p>
              {i.diagnosis && (
                <div className={'diag diag-' + i.diagnosis.status}>
                  <strong>Diagnosis</strong> <small>{i.diagnosis.verdict} · {i.diagnosis.confidence ?? '—'} · {i.diagnosis.model}</small>
                  <p>{i.diagnosis.summary}</p>
                  {i.diagnosis.rootCause && <p><em>Root cause.</em> {i.diagnosis.rootCause}</p>}
                  <ul>{i.diagnosis.citations.map((c: any, n: number) => <li key={n}><code>{c.repo}/{c.file}:{c.line}</code> <small>{c.role}</small><br /><code className="q">{c.quote}</code></li>)}</ul>
                  {i.diagnosis.logQuotes.map((q: string, n: number) => <p key={n}><code className="q">{q}</code></p>)}
                  {i.diagnosis.suggestedFix && <p><em>Suggested fix (not applied).</em> {i.diagnosis.suggestedFix}</p>}
                </div>
              )}
              {i.evidence.length > 0 && <p>{i.evidence.map((e: any) => <a key={e.url} href={e.url.replace(/^https?:\/\/[^/]+/, '')} target="_blank" rel="noreferrer">{e.name} </a>)}</p>}
            </details>
          ))}
        </>
      )}
    </section>
  );
}

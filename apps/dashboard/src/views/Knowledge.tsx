import React, {useCallback, useEffect, useState} from 'react';

type Api = (u: string, b?: unknown) => Promise<any>;

/**
 * M7 Knowledge panel: a target's SkillTree and Hermes memory, with audit chips and pruning of auto-distilled Learned
 * bullets. Human-authored sections are shown but never editable here; changes to them go through review in Git.
 */
export function KnowledgePanel({project, api}: {project: string; api: Api}) {
  const [k, setK] = useState<any>(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      setK(await api('/projects/' + encodeURIComponent(project) + '/knowledge'));
      setSelected(new Set());
    } catch (e: any) {
      setError(String(e?.message ?? 'Could not load knowledge'));
    }
  }, [api, project]);
  useEffect(() => void load(), [load]);

  async function prune() {
    if (!k?.memory || !selected.size) return;
    if (!window.confirm(`Remove ${selected.size} auto-distilled lesson(s) from ${k.memoryFile}?`)) return;
    setBusy(true);
    setNotice('');
    try {
      const r = await api('/projects/' + encodeURIComponent(project) + '/knowledge/learned/prune', {ids: [...selected], sha256: k.memory.sha256});
      setNotice(`Removed ${r.removed} lesson(s).`);
      await load();
    } catch (e: any) {
      setError(String(e?.message ?? 'Prune failed') + (/changed/.test(String(e?.message)) ? ' (reloaded the latest version)' : ''));
      await load();
    } finally {
      setBusy(false);
    }
  }

  if (error && !k) return <p className="muted">Knowledge: {error}</p>;
  if (!k) return <p className="muted">Loading knowledge…</p>;
  const issues: string[] = [...(k.issues ?? []), ...(k.memory?.audit ?? [])];
  const skills: any[] = k.skills ?? [];
  const featureMap: any[] = Array.isArray(k.featureMap) ? k.featureMap : [];
  const skillDrift: any[] = Array.isArray(k.skillDrift) ? k.skillDrift : [];
  const roots = skills.filter(s => !s.parent);
  return (
    <div className="knowledge-panel">
      <h3>Target knowledge &amp; Feature Map</h3>
      <div className="chip-row">
        <span className="chip">{k.memoryFile ?? 'no memory file'}</span>
        {k.memory && <span className="chip">memory {k.memory.chars} chars ≈ {k.memory.estTokens} tokens</span>}
        <span className="chip">{skills.length} skill(s)</span>
        <span className="chip">{featureMap.length} feature(s)</span>
        <span className={'chip ' + (issues.length || skills.some(s => s.issues?.length) ? 'chip-bad' : 'chip-ok')}>
          {issues.length || skills.some(s => s.issues?.length) ? 'hygiene issues' : 'hygiene ok'}
        </span>
        <span className={'chip ' + (skillDrift.length ? 'chip-warn' : 'chip-ok')}>
          {skillDrift.length ? `${skillDrift.length} skill drift warning(s)` : 'catalog drift ok'}
        </span>
      </div>
      {issues.length > 0 && <ul>{issues.map(i => <li key={i}><code>{i}</code></li>)}</ul>}
      {skillDrift.length > 0 && (
        <div className="banner" style={{margin: '8px 0'}}>
          <strong>Skill / Catalog Drift Detected:</strong>
          <ul style={{margin: '4px 0 0'}}>
            {skillDrift.map((d, idx) => (
              <li key={idx}><code>{d.skill}</code> → <code>{d.prefix}</code> ({d.reason})</li>
            ))}
          </ul>
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {notice && <p className="muted">{notice}</p>}

      {featureMap.length > 0 && (
        <>
          <h4>Feature Map (shared user-facing vocabulary)</h4>
          <table>
            <thead><tr><th>Feature</th><th>Area</th><th>Routes</th><th>API Prefixes</th><th>BRD / Missions</th></tr></thead>
            <tbody>
              {featureMap.map((f: any) => (
                <tr key={f.id}>
                  <td><strong>{f.name}</strong><br /><small className="muted">{f.summary}</small></td>
                  <td><span className="chip">{f.area}</span></td>
                  <td><small>{(f.routes ?? []).slice(0, 5).map((r: string) => <code key={r} style={{marginRight: '4px'}}>{r}</code>)}{(f.routes?.length ?? 0) > 5 ? ` +${f.routes.length - 5}` : ''}</small></td>
                  <td><small>{(f.apiPrefixes ?? []).map((a: string) => <code key={a} style={{marginRight: '4px'}}>{a}</code>)}</small></td>
                  <td>
                    <small>
                      {(f.brdRuleIds ?? []).map((b: string) => <span key={b} className="chip" style={{marginRight: '4px'}}>{b}</span>)}
                      {(f.missionIds ?? []).map((m: string) => <span key={m} className="chip chip-info" style={{marginRight: '4px'}}>{m}</span>)}
                    </small>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h4>SkillTree (loaded on demand by route)</h4>
      {skills.length === 0 ? <p className="muted">No skills yet.</p> : (
        <ul>
          {[...roots, ...skills.filter(s => s.parent && !skills.some(r => r.name === s.parent))].map(s => (
            <li key={s.file}>
              <SkillLine s={s} />
              {skills.filter(c => c.parent === s.name).length > 0 && (
                <ul>{skills.filter(c => c.parent === s.name).map(c => <li key={c.file}><SkillLine s={c} /></li>)}</ul>
              )}
            </li>
          ))}
        </ul>
      )}

      <h4>Memory</h4>
      <p className="muted">Human sections (edit in Git): {(k.memory?.humanSections ?? []).map((h: any) => `${h.heading} (${h.chars})`).join(', ') || 'none'}</p>
      <h4>Learned (auto-distilled after runs)</h4>
      {!(k.memory?.learned ?? []).length ? <p className="muted">No learned lessons yet.</p> : (
        <>
          <ul className="learned-list">
            {k.memory.learned.map((b: any) => (
              <li key={b.id}>
                <label>
                  <input type="checkbox" checked={selected.has(b.id)} onChange={e => {
                    const next = new Set(selected);
                    if (e.target.checked) next.add(b.id);
                    else next.delete(b.id);
                    setSelected(next);
                  }} /> {b.text}
                </label>
              </li>
            ))}
          </ul>
          <button type="button" className="btn-danger" disabled={busy || !selected.size} onClick={() => void prune()}>Remove selected ({selected.size})</button>
        </>
      )}
    </div>
  );
}

function SkillLine({s}: {s: any}) {
  if (!s.name) return <span><code>{s.file}</code> <span className="chip chip-bad">{(s.issues ?? []).join(', ')}</span></span>;
  return (
    <span>
      <strong>{s.name}</strong> — {s.summary} <small className="muted">({s.chars} chars ≈ {s.estTokens} tok · {s.surfaces.join(', ')} · {s.routes.slice(0, 6).join(' ')}{s.routes.length > 6 ? ' …' : ''})</small>
      {s.issues?.length > 0 && <span className="chip chip-bad">{s.issues.join(', ')}</span>}
    </span>
  );
}

/** M7 persona × display matrix (mobile-explore), aggregated from finished jobs. */
export function PersonaMatrix({project, api, open}: {project: string; api: Api; open?: (id: string) => void}) {
  const [rows, setRows] = useState<any[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!project) return;
    setError('');
    api('/projects/' + encodeURIComponent(project) + '/persona-matrix').then(setRows).catch(e => setError(String(e?.message ?? e)));
  }, [api, project]);
  return (
    <article className="card">
      <h2>Persona × display matrix (mobile-explore)</h2>
      {error ? <p className="error">{error}</p> : !rows ? <p className="muted">Loading…</p> : !rows.length ? <p className="muted">No finished mobile-explore runs yet.</p> : (
        <table>
          <thead><tr><th>Persona</th><th>Display</th><th>Runs</th><th>Routes (mean)</th><th>States (mean)</th><th>API ops (mean)</th><th>Defects</th><th>Cards</th><th>&lt;48dp</th><th>Unlabeled</th><th>Tokens (mean)</th><th>Last run</th></tr></thead>
          <tbody>{rows.map(r => (
            <tr key={r.persona + r.display}>
              <td>{r.persona}</td><td>{r.display}</td><td>{r.runs}</td><td>{r.meanRoutes}</td><td>{r.meanStates}</td><td>{r.meanApiOps}</td>
              <td>{r.defects}</td><td>{r.decisionCards}</td><td>{r.smallTargets}</td><td>{r.unlabeled}</td><td>{r.meanTokens}</td>
              <td>{open ? <button type="button" className="link" onClick={() => open(r.lastJobId)}>{String(r.lastJobId).slice(0, 8)}</button> : String(r.lastJobId).slice(0, 8)}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      <p className="muted">Display overrides apply only on TestingAgent-owned <code>ta-*</code> AVDs; on physical phones they are skipped and the persona runs unchanged.</p>
    </article>
  );
}

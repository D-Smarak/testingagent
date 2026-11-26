import React, {useCallback, useEffect, useState} from 'react';
import {ago} from '../api.ts';
import {Badge, EmptyState, Modal, Scroll} from '../components.tsx';
import {KnowledgeItems} from './KnowledgeItems.tsx';

type Api = (u: string, b?: unknown, m?: string) => Promise<any>;

/**
 * Target knowledge panel: Feature Map (human product areas -> routes & APIs), SkillTree playbooks,
 * Learned auto-distilled notes (prunable via accessible modal), and M9 30-day Execution Memory.
 */
export function KnowledgePanel({project, api, environments = []}: {project: string; api: Api; environments?: string[]}) {
  const [k, setK] = useState<any>(null);
  const [execMem, setExecMem] = useState<any[]>([]);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirmPrune, setConfirmPrune] = useState(false);
  const [deleteMemTarget, setDeleteMemTarget] = useState<any>(null);
  const [subTab, setSubTab] = useState<'items' | 'features' | 'skills' | 'memory' | 'execmem'>('items');

  const load = useCallback(async () => {
    setError('');
    try {
      const [knowledge, mem] = await Promise.all([
        api('/projects/' + encodeURIComponent(project) + '/knowledge'),
        api('/projects/' + encodeURIComponent(project) + '/execution-memory?limit=50').catch(() => []),
      ]);
      setK(knowledge);
      setExecMem(Array.isArray(mem) ? mem : []);
      setSelected(new Set());
    } catch (e: any) {
      setError(String(e?.message ?? 'Could not load project knowledge'));
    }
  }, [api, project]);

  useEffect(() => {
    void load();
  }, [load]);

  async function pruneSelected() {
    if (!k?.memory || !selected.size) return;
    setConfirmPrune(false);
    setBusy(true);
    setNotice('');
    try {
      const r = await api('/projects/' + encodeURIComponent(project) + '/knowledge/learned/prune', {
        ids: [...selected],
        sha256: k.memory.sha256,
      });
      setNotice(`Removed ${r.removed} auto-learned note(s).`);
      await load();
    } catch (e: any) {
      setError(String(e?.message ?? 'Remove failed') + (/changed/.test(String(e?.message)) ? ' (reloaded latest file)' : ''));
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function deleteExecMemory(item: any) {
    setDeleteMemTarget(null);
    setBusy(true);
    try {
      await api(`/projects/${encodeURIComponent(project)}/execution-memory/${encodeURIComponent(item.id)}`, undefined, 'DELETE');
      setNotice('Removed runtime memory entry.');
      await load();
    } catch (e: any) {
      setError(String(e?.message ?? 'Could not remove memory entry'));
    } finally {
      setBusy(false);
    }
  }

  if (error && !k) return <div className="alert alert-warn small-copy">Knowledge unavailable: {error}</div>;
  if (!k) return <p className="small-copy muted">Loading project knowledge…</p>;

  const issues: string[] = [...(k.issues ?? []), ...(k.memory?.audit ?? [])];
  const skills: any[] = k.skills ?? [];
  const featureMap: any[] = Array.isArray(k.featureMap) ? k.featureMap : [];
  const skillDrift: any[] = Array.isArray(k.skillDrift) ? k.skillDrift : [];
  const learned: any[] = Array.isArray(k.memory?.learned) ? k.memory.learned : [];
  const roots = skills.filter(s => !s.parent);

  return (
    <div className="stack" style={{marginTop: 12}}>
      <div className="row-gap">
        <span className="chip">{featureMap.length} product feature(s)</span>
        <span className="chip">{skills.length} playbook skill(s)</span>
        <span className="chip">{learned.length} learned note(s)</span>
        <span className="chip">{execMem.length} runtime memory item(s)</span>
        <span className={'chip ' + (issues.length || skills.some(s => s.issues?.length) ? 'chip-bad' : 'chip-ok')}>
          {issues.length || skills.some(s => s.issues?.length) ? 'Safety check issues' : 'Hygiene clean'}
        </span>
        <span className={'chip ' + (skillDrift.length ? 'chip-warn' : 'chip-ok')}>
          {skillDrift.length ? `${skillDrift.length} route drift warning(s)` : 'Routes synced'}
        </span>
      </div>

      {error && <div className="alert alert-error small-copy">{error}</div>}
      {notice && <div className="alert alert-ok small-copy">{notice}</div>}
      {issues.length > 0 && (
        <div className="alert alert-error small-copy">
          <div>
            <strong>Hygiene checks flagged:</strong>
            <ul style={{margin: '4px 0 0', paddingLeft: 18}}>
              {issues.map(i => <li key={i}><code>{i}</code></li>)}
            </ul>
          </div>
        </div>
      )}
      {skillDrift.length > 0 && (
        <div className="alert alert-warn small-copy">
          <div>
            <strong>Skill / Route Drift Detected:</strong>
            <ul style={{margin: '4px 0 0', paddingLeft: 18}}>
              {skillDrift.map((d, idx) => (
                <li key={idx}><code>{d.skill}</code> → <code>{d.prefix}</code> ({d.reason})</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <div className="tab-bar" style={{marginBottom: 4}}>
        <button type="button" className={'tab-btn ' + (subTab === 'items' ? 'active' : '')} onClick={() => setSubTab('items')}>
          Team knowledge
        </button>
        <button type="button" className={'tab-btn ' + (subTab === 'features' ? 'active' : '')} onClick={() => setSubTab('features')}>
          Feature Map ({featureMap.length})
        </button>
        <button type="button" className={'tab-btn ' + (subTab === 'skills' ? 'active' : '')} onClick={() => setSubTab('skills')}>
          Playbook Skills ({skills.length})
        </button>
        <button type="button" className={'tab-btn ' + (subTab === 'memory' ? 'active' : '')} onClick={() => setSubTab('memory')}>
          Learned Notes ({learned.length})
        </button>
        <button type="button" className={'tab-btn ' + (subTab === 'execmem' ? 'active' : '')} onClick={() => setSubTab('execmem')}>
          Runtime Memory ({execMem.length})
        </button>
      </div>

      {subTab === 'items' && <KnowledgeItems project={project} api={api} environments={environments} />}

      {subTab === 'features' && (
        featureMap.length ? (
          <Scroll>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Product Feature</th>
                  <th>Area</th>
                  <th>App Screens / Routes</th>
                  <th>Backend APIs</th>
                  <th>Rules &amp; Missions</th>
                </tr>
              </thead>
              <tbody>
                {featureMap.map((f: any) => (
                  <tr key={f.id}>
                    <td>
                      <strong>{f.name}</strong>
                      {f.summary && <div className="small-copy muted">{f.summary}</div>}
                    </td>
                    <td><span className="chip">{f.area}</span></td>
                    <td>
                      <div className="row-gap" style={{gap: 4}}>
                        {(f.routes ?? []).slice(0, 5).map((r: string) => <code key={r}>{r}</code>)}
                        {(f.routes?.length ?? 0) > 5 && <span className="small-copy muted">+{f.routes.length - 5} more</span>}
                      </div>
                    </td>
                    <td>
                      <div className="row-gap" style={{gap: 4}}>
                        {(f.apiPrefixes ?? []).map((a: string) => <code key={a}>{a}</code>)}
                      </div>
                    </td>
                    <td>
                      <div className="row-gap" style={{gap: 4}}>
                        {(f.brdRuleIds ?? []).map((b: string) => <span key={b} className="chip">{b}</span>)}
                        {(f.missionIds ?? []).map((m: string) => <span key={m} className="chip chip-info">{m}</span>)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        ) : (
          <EmptyState title="No feature map declared" body="Add featureMap entries to the project manifest to map screens, APIs, and business rules." />
        )
      )}

      {subTab === 'skills' && (
        skills.length ? (
          <div className="list-stack">
            {[...roots, ...skills.filter(s => s.parent && !skills.some(r => r.name === s.parent))].map(s => (
              <div key={s.file} className="list-row" style={{alignItems: 'flex-start'}}>
                <div className="min-w-0 stack-sm" style={{gap: 4}}>
                  <div className="row-gap">
                    <strong>{s.name || s.file}</strong>
                    {s.estTokens != null && <span className="chip">~{s.estTokens} tokens</span>}
                    {(s.surfaces ?? []).map((sf: string) => <span key={sf} className="chip chip-info">{sf}</span>)}
                    {s.issues?.length > 0 && <span className="chip chip-bad">{s.issues.join(', ')}</span>}
                  </div>
                  {s.summary && <p className="small-copy">{s.summary}</p>}
                  {(s.routes?.length ?? 0) > 0 && (
                    <div className="row-gap" style={{gap: 4}}>
                      {s.routes.slice(0, 6).map((r: string) => <code key={r}>{r}</code>)}
                      {s.routes.length > 6 && <span className="small-copy muted">+{s.routes.length - 6} more</span>}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState title="No playbook skills yet" body="Skill files under targets/<project>/skills/*.md appear here automatically." />
        )
      )}

      {subTab === 'memory' && (
        <div className="stack-sm">
          <div className="small-copy muted">
            Human-authored sections (edited in Git): {(k.memory?.humanSections ?? []).map((h: any) => h.heading).join(', ') || 'none'}
          </div>
          {!learned.length ? (
            <EmptyState title="No auto-learned notes yet" body="After exploration runs complete, TestingAgent records safe learned screen notes here." />
          ) : (
            <>
              <div className="list-stack">
                {learned.map((b: any) => (
                  <label key={b.id} className="list-row" style={{cursor: 'pointer', justifyContent: 'flex-start'}}>
                    <input
                      type="checkbox"
                      checked={selected.has(b.id)}
                      onChange={e => {
                        const next = new Set(selected);
                        if (e.target.checked) next.add(b.id);
                        else next.delete(b.id);
                        setSelected(next);
                      }}
                    />
                    <span className="small-copy">{b.text}</span>
                  </label>
                ))}
              </div>
              <div className="row-gap">
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={busy || !selected.size}
                  onClick={() => setConfirmPrune(true)}
                >
                  Remove selected ({selected.size})
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {subTab === 'execmem' && (
        execMem.length ? (
          <Scroll>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Kind</th>
                  <th>Area / Route</th>
                  <th>Hits</th>
                  <th>Expires</th>
                  <th>Summary</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {execMem.map((m: any) => (
                  <tr key={m.id}>
                    <td><Badge value={m.kind} /></td>
                    <td><code>{m.route_pattern || '*'}</code> <span className="small-copy muted">({m.surface})</span></td>
                    <td className="tabular">{m.hit_count}</td>
                    <td className="small-copy muted">{ago(m.expires_at)}</td>
                    <td className="small-copy">
                      {m.payload?.summary || m.payload?.reason || m.payload?.label || m.fingerprint}
                    </td>
                    <td>
                      <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={() => setDeleteMemTarget(m)}>
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        ) : (
          <EmptyState title="No active runtime memory entries" body="Transient overlays, route quirks, and anti-patterns learned during runs expire automatically after 30 days." />
        )
      )}

      <Modal
        open={confirmPrune}
        title={`Remove ${selected.size} learned note(s)?`}
        subtitle={k.memoryFile ? `Updates ${k.memoryFile} without touching human-authored sections.` : undefined}
        onClose={() => setConfirmPrune(false)}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setConfirmPrune(false)}>Cancel</button>
            <button type="button" className="btn btn-danger" onClick={() => void pruneSelected()}>Remove notes</button>
          </>
        }
      >
        <p className="small-copy">Only the checked auto-distilled bullets will be removed. Your human-edited sections stay untouched.</p>
      </Modal>

      <Modal
        open={Boolean(deleteMemTarget)}
        title="Remove runtime memory entry?"
        onClose={() => setDeleteMemTarget(null)}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setDeleteMemTarget(null)}>Cancel</button>
            <button type="button" className="btn btn-danger" onClick={() => void deleteExecMemory(deleteMemTarget)}>Remove</button>
          </>
        }
      >
        <p className="small-copy">Remove <code>{deleteMemTarget?.kind}</code> on <code>{deleteMemTarget?.route_pattern || '*'}</code>?</p>
      </Modal>
    </div>
  );
}

/** Persona × display matrix (mobile-explore), wrapped in Scroll so narrow mobile screens never overflow. */
export function PersonaMatrix({project, api, open}: {project: string; api: Api; open?: (id: string) => void}) {
  const [rows, setRows] = useState<any[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!project) return;
    setError('');
    api('/projects/' + encodeURIComponent(project) + '/persona-matrix')
      .then(setRows)
      .catch(e => setError(String(e?.message ?? e)));
  }, [api, project]);

  return (
    <div className="card">
      <div className="card-header">
        <div>
          <h2>User Personas &amp; Display Accessibility</h2>
          <p className="small-copy muted">
            Compares how different user styles and display settings (large text, dark mode) perform during mobile app exploration.
          </p>
        </div>
      </div>
      <div className="card-body" style={{padding: 0}}>
        {error ? (
          <div style={{padding: 16}} className="alert alert-error">{error}</div>
        ) : !rows ? (
          <div style={{padding: 16}} className="muted">Loading persona stats…</div>
        ) : !rows.length ? (
          <div style={{padding: 16}}>
            <EmptyState title="No mobile exploration runs yet" body="Run Mobile App Exploration to compare user personas and accessibility settings." />
          </div>
        ) : (
          <Scroll>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Persona</th>
                  <th>Display Mode</th>
                  <th>Runs</th>
                  <th>Avg Screens</th>
                  <th>Avg States</th>
                  <th>Avg APIs</th>
                  <th>Bugs</th>
                  <th>Decisions</th>
                  <th>Small Tap Targets</th>
                  <th>Unlabeled</th>
                  <th>Avg Tokens</th>
                  <th>Latest Run</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.persona + '|' + r.display}>
                    <td><strong>{r.persona}</strong></td>
                    <td><span className="chip">{r.display}</span></td>
                    <td className="tabular">{r.runs}</td>
                    <td className="tabular">{r.meanRoutes}</td>
                    <td className="tabular">{r.meanStates}</td>
                    <td className="tabular">{r.meanApiOps}</td>
                    <td className="tabular">{r.defects}</td>
                    <td className="tabular">{r.decisionCards}</td>
                    <td className="tabular">{r.smallTargets}</td>
                    <td className="tabular">{r.unlabeled}</td>
                    <td className="tabular">{r.meanTokens}</td>
                    <td>
                      {r.lastJobId ? (
                        open ? (
                          <button type="button" className="link-btn mono" onClick={() => open(r.lastJobId)}>
                            {String(r.lastJobId).slice(0, 8)}
                          </button>
                        ) : (
                          <code className="mono">{String(r.lastJobId).slice(0, 8)}</code>
                        )
                      ) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
      </div>
    </div>
  );
}

import React, {useEffect, useMemo, useState} from 'react';
import {ago, v2Projects} from '../api.ts';
import {EmptyState, Lightbox, Scroll} from '../components.tsx';
import {IconAlert, IconExternal, IconPhone} from '../icons.tsx';

type MatrixSurface = 'android' | 'flutter' | 'web' | 'api';

const SURFACES: {id: MatrixSurface; label: string}[] = [
  {id: 'android', label: 'Mobile App'},
  {id: 'flutter', label: 'Flutter'},
  {id: 'web', label: 'Web'},
  {id: 'api', label: 'API'},
];

type MatrixData = {
  surface: string;
  locations: string[];
  profiles: string[];
  cells: any[];
};

function cellState(c: any): {cls: 'ok' | 'bad' | 'blocked' | 'none'; symbol: string; label: string} {
  if (!c) return {cls: 'none', symbol: '·', label: 'Not run in the last 7 days'};
  if (c.failed > 0) return {cls: 'bad', symbol: '✕', label: 'Failed'};
  if (c.blocked > 0 && !c.passed) return {cls: 'blocked', symbol: '!', label: 'Blocked'};
  return {cls: 'ok', symbol: '✓', label: 'Passed'};
}

/** Routes/screens × device profiles with a sticky side preview showing the clicked cell's screenshot and run. */
export function Matrix({
  data,
  projectName,
  api,
  openRun,
  open,
  embedded,
}: {
  data: any;
  projectName?: string;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  openRun?: (id: string) => void;
  open?: (id: string) => void;
  embedded?: boolean;
}) {
  const handleOpenRun = openRun ?? open ?? (() => {});
  const v2 = v2Projects(data.projects ?? []);
  const projectList: any[] = v2.length ? v2 : (data.projects ?? []);

  const [project, setProject] = useState<string>(() => projectName || projectList[0]?.name || '');
  useEffect(() => {
    if (projectName && projectName !== project) {
      setProject(projectName);
    } else if (!project && projectList[0]?.name) {
      setProject(projectList[0].name);
    }
  }, [projectName, projectList, project]);

  const currentProjectObj = useMemo(
    () => (data.projects ?? []).find((p: any) => p.name === project) ?? projectList[0] ?? null,
    [data.projects, project, projectList],
  );
  const isMobileProject = Boolean(
    currentProjectObj?.config?.targets?.some((t: any) => t.kind === 'flutter') ||
      currentProjectObj?.config?.packageName,
  );

  const [surface, setSurface] = useState<MatrixSurface>(() => (isMobileProject ? 'android' : 'web'));
  const [bySurface, setBySurface] = useState<Record<string, MatrixData>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedCell, setSelectedCell] = useState<any>(null);
  const [zoom, setZoom] = useState<{url: string; title: string} | null>(null);

  useEffect(() => {
    if (!project) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    setSelectedCell(null);

    Promise.allSettled(
      SURFACES.map(s => api(`/projects/${encodeURIComponent(project)}/matrix?surface=${s.id}`)),
    )
      .then(results => {
        if (cancelled) return;
        const map: Record<string, MatrixData> = {};
        let firstError = '';
        SURFACES.forEach((s, idx) => {
          const r = results[idx];
          if (r.status === 'fulfilled' && r.value) {
            map[s.id] = {
              surface: s.id,
              locations: Array.isArray(r.value.locations) ? r.value.locations : [],
              profiles: Array.isArray(r.value.profiles) ? r.value.profiles : [],
              cells: Array.isArray(r.value.cells) ? r.value.cells : [],
            };
          } else {
            map[s.id] = {surface: s.id, locations: [], profiles: [], cells: []};
            if (!firstError && r.status === 'rejected') {
              firstError = String((r.reason as Error)?.message ?? 'Could not load device matrix');
            }
          }
        });
        setBySurface(map);
        const allFailed = results.every(r => r.status === 'rejected');
        if (allFailed && firstError) setError(firstError);

        // Pick preferred non-empty surface cleanly on initial project load
        const preferredOrder: MatrixSurface[] = isMobileProject
          ? ['android', 'flutter', 'web', 'api']
          : ['web', 'android', 'flutter', 'api'];
        const firstPopulated = preferredOrder.find(id => (map[id]?.cells?.length ?? 0) > 0);
        setSurface(prev => ((map[prev]?.cells?.length ?? 0) > 0 ? prev : firstPopulated ?? preferredOrder[0]));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [api, project, isMobileProject]);

  const matrix = bySurface[surface] ?? null;

  const cellMap = useMemo(() => {
    const map = new Map<string, any>();
    for (const c of matrix?.cells ?? []) {
      map.set(`${c.location}\0${c.profile}`, c);
    }
    return map;
  }, [matrix]);

  // Auto-select the first interesting cell (failed, or first with screenshot, or first cell) when switching surface
  useEffect(() => {
    if (!matrix?.cells?.length) {
      setSelectedCell(null);
      return;
    }
    const firstInteresting =
      matrix.cells.find((c: any) => c.failed > 0 && c.screenshotId) ??
      matrix.cells.find((c: any) => c.failed > 0) ??
      matrix.cells.find((c: any) => c.screenshotId) ??
      matrix.cells[0];
    setSelectedCell(firstInteresting ?? null);
  }, [surface, matrix]);

  const activeCell = selectedCell;
  const activeState = activeCell ? cellState(activeCell) : null;

  return (
    <div className="stack">
      {!embedded && (
        <div className="page-head">
          <div>
            <h1>Device matrix</h1>
            <p className="page-subtitle">
              Latest check status across every screen and device profile over the last 7 days. Click any cell to inspect its screenshot.
            </p>
          </div>
          {!projectName && projectList.length > 1 && (
            <div className="page-actions">
              <select aria-label="Project" value={project} onChange={e => setProject(e.target.value)}>
                {projectList.map((p: any) => (
                  <option key={p.id} value={p.name}>{p.name}</option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}

      {/* Surface Tabs with Exact Counts */}
      <div className="row-between">
        <div className="tab-bar" style={{marginBottom: 0, borderBottom: 0}} role="tablist" aria-label="Matrix surface">
          {SURFACES.map(s => {
            const count = bySurface[s.id]?.cells?.length ?? 0;
            return (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={surface === s.id}
                className={'tab-btn' + (surface === s.id ? ' active' : '')}
                onClick={() => setSurface(s.id)}
              >
                {s.label} <span className="chip" style={{padding: '0 6px', fontSize: '11px'}}>{count}</span>
              </button>
            );
          })}
        </div>

        <div className="row-gap small-copy muted">
          <span className="row-nowrap" style={{gap: '4px'}}>
            <span className="m-cell ok" aria-hidden="true">✓</span> Passed
          </span>
          <span className="row-nowrap" style={{gap: '4px'}}>
            <span className="m-cell bad" aria-hidden="true">✕</span> Failed
          </span>
          <span className="row-nowrap" style={{gap: '4px'}}>
            <span className="m-cell blocked" aria-hidden="true">!</span> Blocked
          </span>
          <span className="row-nowrap" style={{gap: '4px'}}>
            <span className="m-cell none" aria-hidden="true">·</span> Not run (7d)
          </span>
        </div>
      </div>

      {error && (
        <div className="alert alert-error" role="alert">
          <IconAlert size={16} />
          <span>{error}</span>
        </div>
      )}

      {loading && !matrix ? (
        <div className="card">
          <div className="card-body muted">Loading device matrix…</div>
        </div>
      ) : !matrix?.cells?.length ? (
        <EmptyState
          icon={<IconPhone size={24} />}
          title={`No ${SURFACES.find(s => s.id === surface)?.label ?? surface} matrix checks in the last 7 days`}
          body="Run a mobile exploration, web check, or Flutter widget test from Runs to populate this grid."
        />
      ) : (
        <div className="matrix-split">
          {/* Left: Scrollable Matrix Table */}
          <div className="card min-w-0">
            <div className="card-header">
              <div>
                <h2>
                  {SURFACES.find(s => s.id === surface)?.label ?? surface} ({matrix.locations.length} screens ×{' '}
                  {matrix.profiles.length} profiles)
                </h2>
              </div>
            </div>
            <div className="card-body" style={{padding: 0}}>
              <Scroll>
                <table className="data-table matrix-table">
                  <thead>
                    <tr>
                      <th style={{minWidth: '150px'}}>Screen / Route</th>
                      {matrix.profiles.map((p: string) => (
                        <th key={p} className="col-rot" title={p}>
                          {p}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {matrix.locations.map((loc: string) => (
                      <tr key={loc}>
                        <td style={{minWidth: '150px'}}>
                          <code>{loc}</code>
                        </td>
                        {matrix.profiles.map((prof: string) => {
                          const c = cellMap.get(`${loc}\0${prof}`);
                          const st = cellState(c);
                          const isSelected =
                            activeCell && activeCell.location === loc && activeCell.profile === prof;
                          return (
                            <td key={prof}>
                              <button
                                type="button"
                                className={`m-cell ${st.cls}${isSelected ? ' selected' : ''}`}
                                disabled={!c}
                                title={
                                  c
                                    ? `${loc} · ${prof}: ${c.passed} passed, ${c.failed} failed${
                                        c.classes?.length ? ' (' + c.classes.join(', ') + ')' : ''
                                      }`
                                    : `${loc} · ${prof}: not run`
                                }
                                aria-label={`${loc} ${prof} ${st.label}`}
                                onClick={() => c && setSelectedCell(c)}
                              >
                                {st.symbol}
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Scroll>
            </div>
          </div>

          {/* Right: Docked Sticky Side Preview Card */}
          <aside
            className="card"
            style={{position: 'sticky', top: 'calc(var(--topbar-h) + 16px)'}}
            aria-label="Selected matrix cell preview"
          >
            {activeCell ? (
              <>
                <div className="card-header">
                  <div className="stack-sm min-w-0">
                    <div className="row-gap">
                      <span className={`m-cell ${activeState?.cls}`} aria-hidden="true">
                        {activeState?.symbol}
                      </span>
                      <strong className="truncate">{activeCell.profile}</strong>
                    </div>
                    <code className="small-copy">{activeCell.location}</code>
                  </div>
                </div>
                <div className="card-body stack">
                  <div className="row-gap">
                    <span className="chip chip-ok">{activeCell.passed ?? 0} passed</span>
                    <span className={'chip ' + (activeCell.failed > 0 ? 'chip-bad' : '')}>
                      {activeCell.failed ?? 0} failed
                    </span>
                    {activeCell.blocked > 0 && (
                      <span className="chip chip-warn">{activeCell.blocked} blocked</span>
                    )}
                    {activeCell.at && <span className="muted small-copy">{ago(activeCell.at)}</span>}
                  </div>

                  {Array.isArray(activeCell.classes) && activeCell.classes.length > 0 && (
                    <div className="stack-sm">
                      <div className="eyebrow" style={{marginBottom: 0}}>Defect Types</div>
                      <div className="row-gap">
                        {activeCell.classes.map((cls: string) => (
                          <span key={cls} className="chip chip-bad">
                            {cls}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {activeCell.screenshotId ? (
                    <div className="stack-sm">
                      <button
                        type="button"
                        onClick={() =>
                          setZoom({
                            url: '/api/v1/artifacts/' + activeCell.screenshotId,
                            title: `${activeCell.location} · ${activeCell.profile}`,
                          })
                        }
                        style={{
                          padding: '8px',
                          border: '1px solid var(--border)',
                          borderRadius: '10px',
                          background: 'var(--bg-stage)',
                          cursor: 'zoom-in',
                          display: 'flex',
                          justifyContent: 'center',
                        }}
                      >
                        <img
                          src={'/api/v1/artifacts/' + activeCell.screenshotId}
                          alt={`Screenshot of ${activeCell.location} on ${activeCell.profile}`}
                          style={{
                            maxWidth: '100%',
                            maxHeight: '380px',
                            objectFit: 'contain',
                            borderRadius: '6px',
                            display: 'block',
                          }}
                        />
                      </button>
                      <span className="muted small-copy" style={{textAlign: 'center'}}>
                        Click screenshot to zoom
                      </span>
                    </div>
                  ) : (
                    <div className="card-subtle small-copy muted" style={{textAlign: 'center'}}>
                      No screenshot stored for this check.
                    </div>
                  )}

                  {activeCell.job_id && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => handleOpenRun(activeCell.job_id)}
                    >
                      Inspect Run → <IconExternal size={13} />
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="card-body">
                <EmptyState
                  title="Select a cell"
                  body="Click any colored square in the matrix to view its pass/fail details and screenshot."
                />
              </div>
            )}
          </aside>
        </div>
      )}

      <Lightbox src={zoom?.url ?? null} title={zoom?.title} onClose={() => setZoom(null)} />
    </div>
  );
}

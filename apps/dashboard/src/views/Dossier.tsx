import {useCallback, useEffect, useMemo, useState} from 'react';
import {buildFilteredDossierPrompt, buildIncidentAgentPrompt, downloadText} from '../agent-export.ts';
import {ago, humanEngine, humanSurface, v2Projects} from '../api.ts';
import {Badge, CopyButton, EmptyState, Lightbox, Severity} from '../components.tsx';
import {IconAlert, IconDownload, IconExternal, IconFilm, IconRefresh, IconSearch, IconShield} from '../icons.tsx';

const PAGE_SIZE = 25;

function normalizeSameOriginUrl(url?: string | null): string {
  if (!url) return '';
  return String(url).replace(/^https?:\/\/[^/]+/, '');
}

function pickIncidentThumbnail(inc: any): {src: string; title: string} | null {
  if (inc?.screenshot) {
    return {src: String(inc.screenshot), title: inc.location || inc.title || 'Screenshot'};
  }
  const ev: any[] = Array.isArray(inc?.evidence) ? inc.evidence : [];
  const imgs = ev.filter(e => /\.(png|jpe?g|webp)$/i.test(String(e?.name ?? '')));
  if (!imgs.length) return null;

  const loc = String(inc?.location ?? '').trim();
  const slug = !loc || loc === '/'
    ? 'root'
    : loc.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 60);
  const profile = String(inc?.deviceProfile ?? '').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
  const matches = slug ? imgs.filter(a => String(a.name ?? '').toLowerCase().includes(slug)) : [];
  const isUx = String(inc?.defectClass ?? '').startsWith('ux-');

  const chosen =
    (isUx ? matches.find(a => String(a.name).toLowerCase().startsWith('ux-') && (!profile || String(a.name).toLowerCase().includes(profile))) : undefined) ??
    (isUx ? matches.find(a => String(a.name).toLowerCase().startsWith('ux-')) : undefined) ??
    matches.find(a => !profile || String(a.name).toLowerCase().includes(profile)) ??
    matches[0] ??
    (imgs.length === 1 ? imgs[0] : null);

  if (!chosen?.url) return null;
  return {
    src: normalizeSameOriginUrl(chosen.url),
    title: chosen.name || inc.location || 'Screenshot',
  };
}

function surfaceMatches(surface: string | undefined | null, filter: string): boolean {
  const s = String(surface ?? '').toLowerCase();
  if (filter === 'all') return true;
  if (filter === 'mobile') return s === 'android' || s === 'flutter';
  if (filter === 'web') return s === 'web';
  if (filter === 'api') return s === 'api' || s === 'websocket';
  return s === filter;
}

/** Bug Dossier: severity-ranked open findings with grounded diagnoses (citations verified against real files). */
export function Dossier({
  data,
  projectName,
  api,
  openIncident,
  openReplay,
  embedded,
}: {
  data: any;
  projectName?: string;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  openIncident?: (id: string) => void;
  openReplay?: (id: string) => void;
  embedded?: boolean;
}) {
  const v2 = v2Projects(data?.projects ?? []);
  const projectList = v2.length ? v2 : (data?.projects ?? []);
  const [selectedProject, setSelectedProject] = useState<string>(projectName || projectList[0]?.name || '');
  const activeProject = projectName || selectedProject || projectList[0]?.name || '';

  const [dossier, setDossier] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [search, setSearch] = useState('');
  const [sevFilter, setSevFilter] = useState<'all' | 'P0' | 'P1' | 'P2' | 'P3'>('all');
  const [surfaceFilter, setSurfaceFilter] = useState<'all' | 'mobile' | 'web' | 'api'>('all');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [zoom, setZoom] = useState<{src: string; title: string} | null>(null);

  useEffect(() => {
    if (!projectName && !selectedProject && projectList[0]?.name) {
      setSelectedProject(projectList[0].name);
    }
  }, [projectName, selectedProject, projectList]);

  const load = useCallback(
    async (signal?: {cancelled: boolean}) => {
      if (!activeProject) {
        setDossier(null);
        setError('');
        setLoading(false);
        return;
      }
      setLoading(true);
      setError('');
      setDossier(null);
      try {
        const res = await api('/projects/' + encodeURIComponent(activeProject) + '/dossier?format=json');
        if (!signal?.cancelled) {
          setDossier(res);
        }
      } catch (e: any) {
        if (!signal?.cancelled) {
          setError(String(e?.message ?? 'Could not load Bug Dossier'));
          setDossier(null);
        }
      } finally {
        if (!signal?.cancelled) {
          setLoading(false);
        }
      }
    },
    [api, activeProject],
  );

  useEffect(() => {
    const state = {cancelled: false};
    setVisibleCount(PAGE_SIZE);
    void load(state);
    return () => {
      state.cancelled = true;
    };
  }, [load]);

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [search, sevFilter, surfaceFilter]);

  const incidents: any[] = Array.isArray(dossier?.incidents) ? dossier.incidents : [];

  const filteredIncidents = useMemo(() => {
    const q = search.trim().toLowerCase();
    return incidents.filter(inc => {
      if (sevFilter !== 'all' && String(inc.severity ?? 'P2').toUpperCase() !== sevFilter) return false;
      if (!surfaceMatches(inc.surface, surfaceFilter)) return false;
      if (q) {
        const diag = inc.diagnosis;
        const hay = [
          inc.title,
          inc.location,
          inc.defectClass,
          inc.deviceProfile,
          inc.engine,
          diag?.summary,
          diag?.rootCause,
          diag?.suggestedFix,
          ...(Array.isArray(diag?.citations) ? diag.citations.map((c: any) => `${c.repo ?? ''}/${c.file}:${c.line}`) : []),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [incidents, sevFilter, surfaceFilter, search]);

  const visibleIncidents = filteredIncidents.slice(0, visibleCount);
  const remaining = Math.max(0, filteredIncidents.length - visibleIncidents.length);

  const filteredPrompt = useMemo(
    () =>
      activeProject
        ? buildFilteredDossierPrompt(activeProject, filteredIncidents, {
            severities: sevFilter === 'all' ? undefined : [sevFilter],
            surface: surfaceFilter,
          })
        : '',
    [activeProject, filteredIncidents, sevFilter, surfaceFilter],
  );

  const groundedCount = useMemo(
    () => filteredIncidents.filter(i => i.diagnosis?.status === 'grounded').length,
    [filteredIncidents],
  );

  return (
    <section className="stack">
      {!embedded && (
        <div className="page-head">
          <div>
            <h1>Bug Dossier</h1>
            <p className="page-subtitle">
              Severity-ranked open findings with grounded source citations and ready-to-paste coding-agent briefs.
            </p>
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-body stack">
          <div className="filter-bar" style={{marginBottom: 0}}>
            {!projectName && projectList.length > 0 && (
              <select
                aria-label="Select project"
                value={activeProject}
                onChange={e => setSelectedProject(e.target.value)}
              >
                {projectList.map((p: any) => (
                  <option key={p.id ?? p.name} value={p.name}>{p.name}</option>
                ))}
              </select>
            )}
            <div className="search-wrap">
              <IconSearch size={15} />
              <input
                type="search"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search findings, routes, citations…"
                aria-label="Search dossier findings"
              />
            </div>
            <select
              aria-label="Filter severity"
              value={sevFilter}
              onChange={e => setSevFilter(e.target.value as 'all' | 'P0' | 'P1' | 'P2' | 'P3')}
            >
              <option value="all">All severities</option>
              <option value="P0">P0</option>
              <option value="P1">P1</option>
              <option value="P2">P2</option>
              <option value="P3">P3</option>
            </select>
            <select
              aria-label="Filter surface"
              value={surfaceFilter}
              onChange={e => setSurfaceFilter(e.target.value as 'all' | 'mobile' | 'web' | 'api')}
            >
              <option value="all">All surfaces</option>
              <option value="mobile">Mobile</option>
              <option value="web">Web</option>
              <option value="api">API</option>
            </select>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={loading || !activeProject}
              onClick={() => void load()}
            >
              <IconRefresh size={14} /> {loading ? 'Loading…' : 'Reload'}
            </button>
          </div>

          {activeProject && (
            <div className="row-between">
              <div className="row-gap">
                <CopyButton
                  variant="primary"
                  size="sm"
                  label="Copy Filtered for Agent"
                  text={filteredPrompt}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!filteredIncidents.length}
                  onClick={() =>
                    downloadText(
                      filteredPrompt,
                      `${activeProject}-dossier.md`,
                      'text/markdown;charset=utf-8',
                    )
                  }
                >
                  <IconDownload size={14} /> Download .md
                </button>
                <a
                  className="btn btn-secondary btn-sm"
                  href={'/api/v1/projects/' + encodeURIComponent(activeProject) + '/dossier?format=html'}
                  download={`${activeProject}-dossier.html`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <IconExternal size={14} /> Download HTML
                </a>
                <a
                  className="btn btn-secondary btn-sm"
                  href={'/api/v1/projects/' + encodeURIComponent(activeProject) + '/dossier?format=sarif'}
                  download={`${activeProject}-dossier.sarif.json`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <IconDownload size={14} /> Download SARIF
                </a>
              </div>
              {dossier && (
                <div className="row-gap small-copy muted">
                  <span>{filteredIncidents.length} matching</span>
                  <span>· {groundedCount} grounded</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {error && (
        <div className="alert alert-error" role="alert">
          <IconAlert size={16} />
          <span>{error}</span>
        </div>
      )}

      {!activeProject ? (
        <EmptyState title="No project selected" body="Select a project to view its verified Bug Dossier." />
      ) : loading ? (
        <div className="card">
          <div className="card-body">
            <p className="muted">Loading Bug Dossier…</p>
          </div>
        </div>
      ) : error ? null : dossier ? (
        <>
          <div className="alert alert-info">
            <IconShield size={16} />
            <span>
              <strong>Scope:</strong>{' '}
              {(dossier.scope?.environments ?? []).map((e: any) => `${e.name} (${e.kind})`).join(', ') || 'local'}{' '}
              · Production execution {dossier.scope?.productionExecution ? 'ENABLED' : 'disabled'}{' '}
              · <strong>{incidents.length}</strong> open · <strong>{dossier.dismissed?.count ?? 0}</strong> dismissed{' '}
              · <strong>{dossier.resolvedLast30Days ?? 0}</strong> resolved (30d)
            </span>
          </div>

          {visibleIncidents.length === 0 ? (
            <EmptyState
              title={incidents.length === 0 ? 'No open findings in this dossier' : 'No findings match your filters'}
              body={
                incidents.length === 0
                  ? 'All tracked probes and assertions are clean.'
                  : 'Try clearing the search query or widening the severity/surface filters.'
              }
            />
          ) : (
            <div className="stack">
              {visibleIncidents.map(inc => {
                const thumb = pickIncidentThumbnail(inc);
                const diag = inc.diagnosis ?? null;
                const evidence: any[] = Array.isArray(inc.evidence) ? inc.evidence : [];

                return (
                  <article key={inc.id} className="card">
                    <div className="card-header">
                      <div className="min-w-0 stack-sm" style={{gap: 6, flex: '1 1 260px'}}>
                        <div className="row-gap">
                          <Severity value={inc.severity} />
                          <Badge value={inc.status} />
                          <span className="chip">{humanSurface(inc.surface)}</span>
                          {inc.location && <code>{inc.location}</code>}
                          <span className="chip tabular">×{inc.occurrences ?? 1}</span>
                        </div>
                        <h3 style={{overflowWrap: 'anywhere'}}>{inc.title}</h3>
                      </div>

                      <div className="row-gap">
                        <CopyButton
                          size="xs"
                          label="Copy for Agent"
                          text={buildIncidentAgentPrompt(inc, activeProject)}
                        />
                        {openIncident && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            onClick={() => openIncident(inc.id)}
                          >
                            Open Details
                          </button>
                        )}
                        {openReplay && inc.correlationId && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            onClick={() => openReplay(inc.correlationId)}
                          >
                            <IconFilm size={13} /> Replay
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="card-body">
                      <div style={{display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-start'}}>
                        {thumb && (
                          <button
                            type="button"
                            onClick={() => setZoom({src: thumb.src, title: thumb.title})}
                            style={{
                              flex: '0 0 auto',
                              maxWidth: '100%',
                              border: '1px solid var(--border)',
                              borderRadius: 8,
                              padding: 6,
                              background: 'var(--bg-stage)',
                              cursor: 'zoom-in',
                            }}
                            aria-label={'Zoom screenshot for ' + inc.title}
                          >
                            <img
                              src={thumb.src}
                              alt={thumb.title}
                              loading="lazy"
                              style={{
                                display: 'block',
                                maxWidth: 'min(220px, 100%)',
                                maxHeight: 240,
                                objectFit: 'contain',
                                borderRadius: 4,
                              }}
                            />
                          </button>
                        )}

                        <div className="stack-sm min-w-0" style={{flex: '1 1 260px'}}>
                          <div className="row-gap small-copy muted">
                            <span>Device: <strong>{inc.deviceProfile || 'any'}</strong></span>
                            <span>· Defect: <code>{inc.defectClass || '—'}</code></span>
                            {inc.engine && <span>· {humanEngine(inc.engine, true)}</span>}
                            {inc.lastSeen && <span>· Last seen {ago(inc.lastSeen)}</span>}
                          </div>

                          {!diag && inc.lastRunSummary && (
                            <p className="small-copy">{inc.lastRunSummary}</p>
                          )}

                          {diag ? (
                            <div className="card-subtle stack-sm">
                              <div className="row-between">
                                <div className="row-gap">
                                  <strong className="small-copy">Root-Cause Diagnosis</strong>
                                  <Badge value={diag.status} />
                                  {diag.verdict && <span className="chip">{diag.verdict}</span>}
                                  {diag.confidence && <span className="chip">{diag.confidence} confidence</span>}
                                </div>
                                {diag.model && <span className="small-copy muted">{diag.model}</span>}
                              </div>

                              {diag.summary && <p className="small-copy">{diag.summary}</p>}

                              {diag.rootCause && (
                                <div>
                                  <div className="eyebrow">Root Cause</div>
                                  <p className="small-copy">{diag.rootCause}</p>
                                </div>
                              )}

                              {diag.suggestedFix && (
                                <div>
                                  <div className="eyebrow">Suggested Fix</div>
                                  <p className="small-copy">{diag.suggestedFix}</p>
                                </div>
                              )}

                              {Array.isArray(diag.citations) && diag.citations.length > 0 && (
                                <div className="stack-sm">
                                  <div className="eyebrow">Verified Source Citations ({diag.citations.length})</div>
                                  {diag.citations.map((c: any, idx: number) => (
                                    <div key={idx} className="citation-card">
                                      <div className="row-between">
                                        <code className="mono">{c.repo ? `${c.repo}/` : ''}{c.file}:{c.line}</code>
                                        {c.role && <span className="chip">{c.role}</span>}
                                      </div>
                                      {c.quote && <pre style={{padding: '6px 9px'}}>{c.quote}</pre>}
                                    </div>
                                  ))}
                                </div>
                              )}

                              {Array.isArray(diag.logQuotes) && diag.logQuotes.length > 0 && (
                                <div className="stack-sm">
                                  <div className="eyebrow">Correlated Logs</div>
                                  {diag.logQuotes.map((q: string, idx: number) => (
                                    <pre key={idx} style={{padding: '6px 9px'}}>{q}</pre>
                                  ))}
                                </div>
                              )}
                            </div>
                          ) : (
                            <p className="small-copy muted">No automated diagnosis recorded yet for this finding.</p>
                          )}

                          {inc.reproduction?.command && (
                            <div className="row-between card-subtle" style={{padding: '8px 12px'}}>
                              <div className="min-w-0 stack-sm" style={{gap: 2}}>
                                <span className="eyebrow" style={{marginBottom: 0}}>Reproduce Command</span>
                                <code>{inc.reproduction.command}</code>
                              </div>
                              <CopyButton
                                size="xs"
                                label="Copy Cmd"
                                text={inc.reproduction.command}
                              />
                            </div>
                          )}

                          {evidence.length > 0 && (
                            <div className="row-gap">
                              {evidence.map((ev, idx) => (
                                <a
                                  key={ev.url || idx}
                                  href={normalizeSameOriginUrl(ev.url)}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="chip link-text"
                                >
                                  {ev.name}
                                </a>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </article>
                );
              })}

              {remaining > 0 && (
                <div className="row-gap">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setVisibleCount(n => n + PAGE_SIZE)}
                  >
                    Show more ({remaining} remaining)
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setVisibleCount(filteredIncidents.length)}
                  >
                    Show all ({filteredIncidents.length})
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      ) : null}

      <Lightbox src={zoom?.src ?? null} title={zoom?.title} onClose={() => setZoom(null)} />
    </section>
  );
}

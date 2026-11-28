import {useCallback, useEffect, useMemo, useState} from 'react';
import {buildFilteredDossierPrompt, buildIncidentAgentPrompt, downloadText} from '../agent-export.ts';
import {ago, humanSurface, v2Projects} from '../api.ts';
import {Badge, CopyButton, EmptyState, Modal, Severity} from '../components.tsx';
import {IconAlert, IconBug, IconCode, IconDownload, IconExternal, IconRefresh, IconSearch} from '../icons.tsx';
import {Dossier} from './Dossier.tsx';

type IncidentsTab = 'list' | 'dossier' | 'export';
type ExportScope = 'all' | 'critical' | 'mobile' | 'api' | 'web';

const LIST_PAGE_SIZE = 50;

function surfaceMatchesFilter(surface: string | null | undefined, filter: string): boolean {
  const s = String(surface ?? '').toLowerCase();
  if (filter === 'all') return true;
  if (filter === 'mobile') return s === 'android' || s === 'flutter';
  if (filter === 'web') return s === 'web';
  if (filter === 'api') return s === 'api' || s === 'websocket';
  if (filter === 'security') return s === 'security' || s === 'infra';
  return s === filter;
}

export function Incidents({
  data,
  projectName,
  openIncident,
  openReplay,
  action,
  api,
  initialTab,
}: {
  data: any;
  projectName: string;
  openIncident: (id: string) => void;
  openReplay: (id: string) => void;
  action: (fn: () => Promise<any>, opts?: {rethrow?: boolean}) => Promise<void>;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  initialTab?: 'list' | 'dossier' | 'export';
}) {
  const [tab, setTab] = useState<IncidentsTab>(initialTab ?? 'list');

  // List filters
  const [search, setSearch] = useState('');
  const [severityFilter, setSeverityFilter] = useState('all');
  const [surfaceFilter, setSurfaceFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<'open' | 'all' | 'resolved' | 'dismissed'>('open');
  const [listLimit, setListLimit] = useState(LIST_PAGE_SIZE);

  // Dismiss modal state
  const [dismissTarget, setDismissTarget] = useState<any>(null);
  const [dismissReason, setDismissReason] = useState('');
  const [dismissError, setDismissError] = useState('');

  // Export for Agent tab state
  const [exportScope, setExportScope] = useState<ExportScope>('all');
  const [handoffData, setHandoffData] = useState<any>(null);
  const [exportDossier, setExportDossier] = useState<any>(null);
  const [exportLoading, setExportLoading] = useState(false);
  const [exportError, setExportError] = useState('');
  const [showRawMarkdown, setShowRawMarkdown] = useState(false);

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  const v2 = v2Projects(data?.projects ?? []);
  const activeProjectName = projectName || v2[0]?.name || data?.projects?.[0]?.name || '';
  const activeProjectId = useMemo(
    () => (data?.projects ?? []).find((p: any) => p.name === activeProjectName)?.id ?? null,
    [data?.projects, activeProjectName],
  );

  useEffect(() => {
    setListLimit(LIST_PAGE_SIZE);
  }, [activeProjectName, search, severityFilter, surfaceFilter, statusFilter]);

  const loadExportData = useCallback(async () => {
    if (!activeProjectName) {
      setHandoffData(null);
      setExportDossier(null);
      setExportError('');
      return;
    }
    setExportLoading(true);
    setExportError('');
    try {
      const enc = encodeURIComponent(activeProjectName);
      const [handoff, dossier] = await Promise.all([
        api('/projects/' + enc + '/handoff-report'),
        api('/projects/' + enc + '/dossier?format=json'),
      ]);
      setHandoffData(handoff);
      setExportDossier(dossier);
    } catch (e: any) {
      setExportError(String(e?.message ?? 'Could not load agent export data'));
    } finally {
      setExportLoading(false);
    }
  }, [api, activeProjectName]);

  useEffect(() => {
    if (tab === 'export') {
      void loadExportData();
    }
  }, [tab, loadExportData]);

  const projectIncidents = useMemo(() => {
    const all: any[] = Array.isArray(data?.incidents) ? data.incidents : [];
    return activeProjectId ? all.filter(i => !i.project_id || i.project_id === activeProjectId) : all;
  }, [data?.incidents, activeProjectId]);

  const filteredList = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projectIncidents.filter(i => {
      const st = String(i.status ?? 'detected');
      if (statusFilter === 'open' && ['resolved', 'dismissed'].includes(st)) return false;
      if (statusFilter === 'resolved' && st !== 'resolved') return false;
      if (statusFilter === 'dismissed' && st !== 'dismissed') return false;
      if (severityFilter !== 'all' && String(i.severity ?? 'P2').toUpperCase() !== severityFilter) return false;
      if (!surfaceMatchesFilter(i.surface, surfaceFilter)) return false;
      if (q) {
        const hay = [i.title, i.location, i.defect_class, i.device_profile, i.id]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [projectIncidents, statusFilter, severityFilter, surfaceFilter, search]);

  const visibleList = filteredList.slice(0, listLimit);
  const remainingList = Math.max(0, filteredList.length - visibleList.length);

  // Scoped export incidents
  const scopedExportIncidents = useMemo(() => {
    const base: any[] = Array.isArray(exportDossier?.incidents) ? exportDossier.incidents : [];
    return base.filter(inc => {
      if (exportScope === 'critical') return inc.severity === 'P0' || inc.severity === 'P1';
      if (exportScope === 'mobile') return inc.surface === 'android' || inc.surface === 'flutter';
      if (exportScope === 'api') return inc.surface === 'api' || inc.surface === 'websocket';
      if (exportScope === 'web') return inc.surface === 'web';
      return true;
    });
  }, [exportDossier, exportScope]);

  const scopedMarkdown = useMemo(() => {
    if (!activeProjectName) return '';
    const severities = exportScope === 'critical' ? ['P0', 'P1'] : undefined;
    const surface = exportScope === 'mobile' || exportScope === 'api' || exportScope === 'web' ? exportScope : 'all';
    const basePrompt = buildFilteredDossierPrompt(activeProjectName, scopedExportIncidents, {severities, surface});
    if (exportScope !== 'all') return basePrompt;

    const lines = [basePrompt];
    const openCards: any[] = handoffData?.report?.openDecisionCards ?? [];
    if (openCards.length) {
      lines.push('## Open Owner Decision Cards');
      lines.push('');
      for (const c of openCards) {
        lines.push(`- **${c.title}** (\`${c.route}\`): ${c.summary}`);
      }
      lines.push('');
    }
    const gaps = handoffData?.report?.coverageGaps;
    if (gaps && (gaps.apiDefect5xxOps?.length || gaps.flutterErrorRoutes?.length || gaps.apiErrorOps?.length)) {
      lines.push('## Coverage Gaps');
      if (gaps.apiDefect5xxOps?.length) {
        lines.push(`- **API 5xx operations (${gaps.apiDefect5xxOps.length}):** ${gaps.apiDefect5xxOps.slice(0, 20).map((x: string) => `\`${x}\``).join(', ')}`);
      }
      if (gaps.flutterErrorRoutes?.length) {
        lines.push(`- **Mobile error routes (${gaps.flutterErrorRoutes.length}):** ${gaps.flutterErrorRoutes.slice(0, 20).map((x: string) => `\`${x}\``).join(', ')}`);
      }
      if (gaps.apiErrorOps?.length) {
        lines.push(`- **API error operations (${gaps.apiErrorOps.length}):** ${gaps.apiErrorOps.slice(0, 20).map((x: string) => `\`${x}\``).join(', ')}`);
      }
      lines.push('');
    }
    return lines.join('\n');
  }, [activeProjectName, exportScope, scopedExportIncidents, handoffData]);

  const openDismissCount = projectIncidents.filter(i => !['resolved', 'dismissed'].includes(i.status)).length;
  const trimmedDismissReason = dismissReason.trim();

  const submitDismiss = () => {
    if (!dismissTarget) return;
    if (trimmedDismissReason.length < 10) {
      setDismissError('Please enter at least 10 characters explaining why this issue is dismissed.');
      return;
    }
    const targetId = dismissTarget.id;
    setDismissError('');
    void action(async () => {
      await api('/incidents/' + encodeURIComponent(targetId) + '/dismiss', {reason: trimmedDismissReason});
      setDismissTarget(null);
      setDismissReason('');
    });
  };

  return (
    <section className="stack">
      <div className="page-head">
        <div>
          <h1>Incidents</h1>
          <p className="page-subtitle">
            Browse deduplicated issues, review grounded root-cause dossiers, and export structured context for coding agents.
          </p>
        </div>
        <div className="page-actions">
          <span className={`chip ${openDismissCount > 0 ? 'chip-warn' : 'chip-ok'}`}>
            {openDismissCount} open issue(s)
          </span>
        </div>
      </div>

      <div className="tab-bar" role="tablist" aria-label="Incidents views">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'list'}
          className={'tab-btn' + (tab === 'list' ? ' active' : '')}
          onClick={() => setTab('list')}
        >
          All Issues
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'dossier'}
          className={'tab-btn' + (tab === 'dossier' ? ' active' : '')}
          onClick={() => setTab('dossier')}
        >
          Bug Dossier
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'export'}
          className={'tab-btn' + (tab === 'export' ? ' active' : '')}
          onClick={() => setTab('export')}
        >
          Export for Agent
        </button>
      </div>

      {tab === 'list' && (
        <div className="stack">
          <div className="filter-bar">
            <div className="search-wrap">
              <IconSearch size={15} />
              <input
                type="search"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search title, route, endpoint, device…"
                aria-label="Search issues"
              />
            </div>
            <select aria-label="Filter severity" value={severityFilter} onChange={e => setSeverityFilter(e.target.value)}>
              <option value="all">All severities</option>
              <option value="P0">P0</option>
              <option value="P1">P1</option>
              <option value="P2">P2</option>
              <option value="P3">P3</option>
            </select>
            <select aria-label="Filter surface" value={surfaceFilter} onChange={e => setSurfaceFilter(e.target.value)}>
              <option value="all">All surfaces</option>
              <option value="mobile">Mobile App</option>
              <option value="web">Web App</option>
              <option value="api">Backend API</option>
              <option value="security">Security &amp; Infra</option>
            </select>
            <select
              aria-label="Filter status"
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value as 'open' | 'all' | 'resolved' | 'dismissed')}
            >
              <option value="open">Open only</option>
              <option value="all">All statuses</option>
              <option value="resolved">Resolved</option>
              <option value="dismissed">Dismissed</option>
            </select>
          </div>

          {visibleList.length === 0 ? (
            <EmptyState
              icon={<IconBug size={24} />}
              title="No matching issues"
              body="Adjust your filters or run a check to detect issues in this project."
            />
          ) : (
            <div className="list-stack">
              {visibleList.map(inc => {
                const isClosed = ['resolved', 'dismissed'].includes(String(inc.status ?? ''));
                return (
                  <article
                    key={inc.id}
                    className="list-row list-row-clickable"
                    role="button"
                    tabIndex={0}
                    onClick={() => openIncident(inc.id)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        openIncident(inc.id);
                      }
                    }}
                  >
                    <div className="min-w-0 stack-sm" style={{gap: 5, flex: '1 1 260px'}}>
                      <div className="row-gap">
                        <Severity value={inc.severity} />
                        <Badge value={inc.status} />
                        <span className="chip">{humanSurface(inc.surface)}</span>
                        <span className="small-copy muted tabular">×{inc.occurrence_count ?? 1}</span>
                      </div>
                      <div style={{fontWeight: 650, color: 'var(--ink)', overflowWrap: 'anywhere'}}>
                        {inc.title}
                      </div>
                      <div className="row-gap small-copy muted">
                        {inc.location && <code>{inc.location}</code>}
                        <span>{inc.device_profile || 'any'}</span>
                        <span>· {ago(inc.updated_at)}</span>
                      </div>
                    </div>

                    <div className="row-gap" onClick={e => e.stopPropagation()}>
                      <CopyButton
                        size="xs"
                        label="Copy for Agent"
                        onClick={async () => {
                          const full = await api('/incidents/' + encodeURIComponent(inc.id)).catch(() => inc);
                          return buildIncidentAgentPrompt(full, activeProjectName);
                        }}
                      />
                      {!isClosed && (
                        <button
                          type="button"
                          className="btn btn-danger-soft btn-xs"
                          onClick={e => {
                            e.stopPropagation();
                            setDismissError('');
                            setDismissReason('');
                            setDismissTarget(inc);
                          }}
                        >
                          Dismiss
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}

              {remainingList > 0 && (
                <div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setListLimit(n => n + LIST_PAGE_SIZE)}
                  >
                    Show more ({remainingList} remaining)
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {tab === 'dossier' && (
        <Dossier
          data={data}
          projectName={activeProjectName}
          api={api}
          openIncident={openIncident}
          openReplay={openReplay}
          embedded
        />
      )}

      {tab === 'export' && (
        <div className="stack">
          {!activeProjectName ? (
            <EmptyState title="No project selected" body="Select a project from the top bar to generate an agent handoff bundle." />
          ) : (
            <>
              <div className="card">
                <div className="card-header">
                  <div>
                    <h2>Coding-Agent Handoff Builder</h2>
                    <p className="small-copy muted">
                      Filter open defects by scope and copy or download a structured, grounded fix brief.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={exportLoading}
                    onClick={() => void loadExportData()}
                  >
                    <IconRefresh size={14} /> {exportLoading ? 'Refreshing…' : 'Reload'}
                  </button>
                </div>
                <div className="card-body stack">
                  <div className="row-gap">
                    {(
                      [
                        {key: 'all', label: 'All Open'},
                        {key: 'critical', label: 'P0+P1 Critical'},
                        {key: 'mobile', label: 'Mobile Only'},
                        {key: 'api', label: 'API Only'},
                        {key: 'web', label: 'Web Only'},
                      ] as const
                    ).map(opt => (
                      <button
                        key={opt.key}
                        type="button"
                        className={`btn btn-sm ${exportScope === opt.key ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => setExportScope(opt.key)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>

                  {exportError && (
                    <div className="alert alert-error" role="alert">
                      <IconAlert size={16} />
                      <span>{exportError}</span>
                    </div>
                  )}

                  {exportLoading && !exportDossier ? (
                    <p className="muted">Building handoff brief…</p>
                  ) : exportDossier ? (
                    <>
                      <div className="stat-grid">
                        <div className="stat-card">
                          <span className="stat-label">Issues in Scope</span>
                          <strong className="stat-value">{scopedExportIncidents.length}</strong>
                          <span className="stat-meta">{exportDossier.incidents?.length ?? 0} total open</span>
                        </div>
                        <div className="stat-card stat-ok">
                          <span className="stat-label">Grounded Diagnoses</span>
                          <strong className="stat-value">
                            {scopedExportIncidents.filter((i: any) => i.diagnosis?.status === 'grounded').length}
                          </strong>
                          <span className="stat-meta">With verified file:line citations</span>
                        </div>
                        <div className="stat-card stat-warn">
                          <span className="stat-label">Open Decisions</span>
                          <strong className="stat-value">{handoffData?.report?.openDecisionCardsCount ?? 0}</strong>
                          <span className="stat-meta">Owner rules pending</span>
                        </div>
                        <div className="stat-card stat-info">
                          <span className="stat-label">API / Mobile Coverage</span>
                          <strong className="stat-value" style={{fontSize: 18}}>
                            {handoffData?.report?.coverage?.apiOps?.pct ?? 0}% / {handoffData?.report?.coverage?.flutterRoutes?.pct ?? 0}%
                          </strong>
                          <span className="stat-meta">Live catalog ledger</span>
                        </div>
                      </div>

                      <div className="row-gap">
                        <CopyButton
                          variant="primary"
                          label="Copy Prompt for Agent"
                          text={scopedMarkdown}
                        />
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() =>
                            downloadText(
                              scopedMarkdown,
                              `${activeProjectName}-agent-handoff.md`,
                              'text/markdown;charset=utf-8',
                            )
                          }
                        >
                          <IconDownload size={14} /> Download .md
                        </button>
                        <a
                          className="btn btn-secondary btn-sm"
                          href={'/api/v1/projects/' + encodeURIComponent(activeProjectName) + '/dossier?format=html'}
                          download={`${activeProjectName}-dossier.html`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <IconExternal size={14} /> Download HTML Dossier
                        </a>
                        <a
                          className="btn btn-secondary btn-sm"
                          href={'/api/v1/projects/' + encodeURIComponent(activeProjectName) + '/dossier?format=sarif'}
                          download={`${activeProjectName}-dossier.sarif.json`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <IconDownload size={14} /> Download SARIF
                        </a>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setShowRawMarkdown(v => !v)}
                        >
                          <IconCode size={14} /> {showRawMarkdown ? 'Hide Raw Markdown' : 'View Raw Markdown'}
                        </button>
                      </div>
                    </>
                  ) : null}
                </div>
              </div>

              {showRawMarkdown && scopedMarkdown && (
                <div className="card">
                  <div className="card-header">
                    <h3>Raw Markdown Handoff Preview</h3>
                    <CopyButton size="xs" label="Copy Markdown" text={scopedMarkdown} />
                  </div>
                  <div className="card-body">
                    <pre style={{maxHeight: 420}}>{scopedMarkdown}</pre>
                  </div>
                </div>
              )}

              {exportDossier && (
                <div className="stack-sm">
                  <div className="eyebrow">Visual Preview ({scopedExportIncidents.length} issue(s) included)</div>
                  {scopedExportIncidents.length === 0 ? (
                    <EmptyState
                      title="No issues in this scope"
                      body="Try choosing All Open or another surface filter to inspect matching issues."
                    />
                  ) : (
                    scopedExportIncidents.slice(0, 40).map((inc: any) => (
                      <div key={inc.id} className="card">
                        <div className="card-body stack-sm">
                          <div className="row-between">
                            <div className="row-gap">
                              <Severity value={inc.severity} />
                              <span className="chip">{humanSurface(inc.surface)}</span>
                              <code>{inc.location}</code>
                              <span className="small-copy muted tabular">×{inc.occurrences ?? 1}</span>
                            </div>
                            <div className="row-gap">
                              <CopyButton
                                size="xs"
                                label="Copy Single"
                                text={buildIncidentAgentPrompt(inc, activeProjectName)}
                              />
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                onClick={() => openIncident(inc.id)}
                              >
                                Open Details
                              </button>
                            </div>
                          </div>
                          <strong style={{overflowWrap: 'anywhere'}}>{inc.title}</strong>
                          {inc.diagnosis ? (
                            <div className="card-subtle stack-sm" style={{gap: 4}}>
                              <div className="row-gap">
                                <Badge value={inc.diagnosis.status} />
                                {inc.diagnosis.citations?.length > 0 && (
                                  <span className="chip chip-ok">
                                    {inc.diagnosis.citations.length} verified citation(s)
                                  </span>
                                )}
                              </div>
                              {inc.diagnosis.summary && <p className="small-copy">{inc.diagnosis.summary}</p>}
                              {inc.diagnosis.suggestedFix && (
                                <p className="small-copy">
                                  <strong>Suggested fix:</strong> {inc.diagnosis.suggestedFix}
                                </p>
                              )}
                            </div>
                          ) : (
                            inc.lastRunSummary && <p className="small-copy muted">{inc.lastRunSummary}</p>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <Modal
        open={Boolean(dismissTarget)}
        title="Dismiss Issue"
        subtitle={dismissTarget ? dismissTarget.title : undefined}
        onClose={() => setDismissTarget(null)}
        footer={
          <>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDismissTarget(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={trimmedDismissReason.length < 10}
              onClick={submitDismiss}
            >
              Confirm Dismiss
            </button>
          </>
        }
      >
        <div className="stack-sm">
          <label className="field">
            <span>Why is this a false positive or accepted risk?</span>
            <textarea
              rows={4}
              value={dismissReason}
              onChange={e => setDismissReason(e.target.value)}
              placeholder="Explain why this issue should be dismissed (minimum 10 characters, audited)…"
            />
            <span className={`field-hint ${trimmedDismissReason.length >= 10 ? 'text-ok' : ''}`}>
              {trimmedDismissReason.length} / 10 characters minimum
            </span>
          </label>
          {dismissError && (
            <div className="alert alert-error" role="alert">
              {dismissError}
            </div>
          )}
        </div>
      </Modal>
    </section>
  );
}

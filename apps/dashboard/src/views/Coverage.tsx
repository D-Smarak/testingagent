import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {ago, v2Projects} from '../api.ts';
import {Badge, EmptyState, ProgressBar, Scroll} from '../components.tsx';
import {IconAlert, IconCheckSquare, IconPlay, IconRefresh, IconSearch} from '../icons.tsx';
import {Matrix} from './Matrix.tsx';

type CoverageTab = 'ledger' | 'matrix';
type SurfaceFilter = 'all' | 'flutter-route' | 'api-op' | 'web-route';
type StatusFilter = 'all' | 'uncovered' | 'clean-2xx' | 'error-5xx' | 'redirected' | '4xx' | 'requires-extra' | 'skipped';

const KIND_LABEL: Record<string, string> = {
  'flutter-route': 'App Screen',
  'api-op': 'Backend API',
  'web-route': 'Web Page',
};

const pctTone = (pct: number): 'ok' | 'warn' | 'bad' => (pct >= 85 ? 'ok' : pct >= 45 ? 'warn' : 'bad');

function plainCoverageStatus(status: string): string {
  switch (status) {
    case 'clean':
      return 'Working';
    case '2xx':
      return 'OK (2xx)';
    case '4xx':
      return 'Validated (4xx)';
    case '5xx':
      return 'Server Error (5xx)';
    case 'error':
      return 'Broken / Error';
    case 'redirected':
      return 'Redirected';
    case 'requires-extra':
      return 'Needs Inputs';
    case 'uncovered':
      return 'Untested';
    case 'skipped':
      return 'Skipped';
    default:
      return status;
  }
}

type NormalizedLedgerItem = {
  catalogKind: string;
  itemKey: string;
  status: string;
  source: string;
  lastJobId: string | null;
  lastStatusCode: number | null;
  durationMs: number | null;
  hitCount: number;
  lastCheckedAt: string | null;
  detail: Record<string, any>;
};

function normalizeItem(raw: any): NormalizedLedgerItem {
  return {
    catalogKind: String(raw.catalogKind ?? raw.catalog_kind ?? 'unknown'),
    itemKey: String(raw.itemKey ?? raw.item_key ?? ''),
    status: String(raw.status ?? 'uncovered'),
    source: String(raw.source ?? '—'),
    lastJobId: raw.lastJobId ?? raw.last_job_id ?? null,
    lastStatusCode: raw.lastStatusCode ?? raw.last_status_code ?? null,
    durationMs: raw.durationMs ?? raw.duration_ms ?? null,
    hitCount: Number(raw.hitCount ?? raw.hit_count ?? 0),
    lastCheckedAt: raw.lastCheckedAt ?? raw.last_checked_at ?? null,
    detail: raw.detail && typeof raw.detail === 'object' ? raw.detail : {},
  };
}

export function Coverage({
  data,
  projectName,
  api,
  action,
  openRun,
  open,
  initialTab,
}: {
  data: any;
  projectName?: string;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  action?: (fn: () => Promise<any>, opts?: {rethrow?: boolean}) => Promise<void> | void;
  openRun?: (id: string) => void;
  open?: (id: string) => void;
  initialTab?: 'ledger' | 'matrix';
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

  const [tab, setTab] = useState<CoverageTab>(initialTab ?? 'ledger');
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  const [ledger, setLedger] = useState<any>(null);
  const [legacyRows, setLegacyRows] = useState<any[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [sweeping, setSweeping] = useState(false);
  const [queuedNotice, setQueuedNotice] = useState<{
    label: string;
    jobs: {id: string; engine: string}[];
    skipped: {surface: string; reason: string}[];
    denied: {surface: string; engine: string; error: string}[];
  } | null>(null);
  const [error, setError] = useState('');

  const [surfaceTab, setSurfaceTab] = useState<SurfaceFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    if (!project) return;
    setLoading(true);
    setError('');
    try {
      const [ledRes, legRes] = await Promise.allSettled([
        api('/projects/' + encodeURIComponent(project) + '/coverage/ledger'),
        api('/projects/' + encodeURIComponent(project) + '/coverage'),
      ]);
      if (ledRes.status === 'fulfilled') {
        setLedger(ledRes.value);
      } else {
        setLedger(null);
        setError(String((ledRes.reason as Error)?.message ?? 'Could not load coverage data'));
      }
      setLegacyRows(legRes.status === 'fulfilled' && Array.isArray(legRes.value) ? legRes.value : []);
    } finally {
      setLoading(false);
    }
  }, [api, project]);

  useEffect(() => {
    setShowAll(false);
    setQueuedNotice(null);
    void load();
  }, [load]);

  const triggerSweep = async (surfaces: ('api' | 'flutter' | 'web')[], label: string) => {
    if (!project) return;
    setSweeping(true);
    setError('');
    const exec = async () => {
      const res = await api('/projects/' + encodeURIComponent(project) + '/coverage/sweep', {surfaces});
      const fromQueued = Array.isArray(res?.queued)
        ? res.queued.map((q: any) => ({
            id: String(q.job?.id ?? q.jobId ?? q.id ?? ''),
            engine: String(q.engine ?? q.job?.engine ?? 'job'),
          }))
        : [];
      const fromLegacy = Array.isArray(res?.queuedJobs)
        ? res.queuedJobs.map((j: any) => ({id: String(j.id ?? j.jobId ?? ''), engine: String(j.engine ?? 'job')}))
        : [];
      setQueuedNotice({
        label,
        jobs: fromQueued.length ? fromQueued : fromLegacy,
        skipped: Array.isArray(res?.skipped) ? res.skipped : [],
        denied: Array.isArray(res?.denied) ? res.denied : [],
      });
      await load();
    };
    try {
      if (action) {
        await action(exec, {rethrow: true});
      } else {
        await exec();
      }
    } catch (e: any) {
      setError(String(e?.message ?? 'Failed to start coverage check'));
    } finally {
      setSweeping(false);
    }
  };

  const summary = ledger?.summary ?? {};
  const flutterSum = summary.flutterRoutes ?? {
    total: 0,
    covered: 0,
    clean: 0,
    error: 0,
    redirected: 0,
    requiresExtra: 0,
    uncovered: 0,
    pct: 0,
  };
  const apiSum = summary.apiOps ?? {
    total: 0,
    covered: 0,
    ok2xx: 0,
    validated4xx: 0,
    defect5xx: 0,
    error: 0,
    uncovered: 0,
    pct: 0,
  };
  const webSum = summary.webRoutes ?? {total: 0, covered: 0, error: 0, skipped: 0, uncovered: 0, pct: 0};

  const items: NormalizedLedgerItem[] = useMemo(
    () => (Array.isArray(ledger?.items) ? ledger.items.map(normalizeItem) : []),
    [ledger],
  );
  const hasLedger = items.length > 0 || flutterSum.total + apiSum.total + webSum.total > 0;

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter(it => {
      if (surfaceTab !== 'all' && it.catalogKind !== surfaceTab) return false;
      const st = it.status;
      if (statusFilter === 'uncovered' && st !== 'uncovered') return false;
      if (statusFilter === 'clean-2xx' && st !== 'clean' && st !== '2xx') return false;
      if (statusFilter === 'error-5xx' && st !== 'error' && st !== '5xx') return false;
      if (statusFilter === 'redirected' && st !== 'redirected') return false;
      if (statusFilter === '4xx' && st !== '4xx') return false;
      if (statusFilter === 'requires-extra' && st !== 'requires-extra') return false;
      if (statusFilter === 'skipped' && st !== 'skipped') return false;
      if (q) {
        const hay = `${it.itemKey} ${it.source} ${st} ${plainCoverageStatus(st)} ${it.lastStatusCode ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, surfaceTab, statusFilter, search]);

  const visibleItems = showAll ? filteredItems : filteredItems.slice(0, 150);

  const countsBySurface = useMemo(() => {
    const counts = {all: items.length, 'flutter-route': 0, 'api-op': 0, 'web-route': 0};
    for (const it of items) {
      if (it.catalogKind === 'flutter-route') counts['flutter-route']++;
      else if (it.catalogKind === 'api-op') counts['api-op']++;
      else if (it.catalogKind === 'web-route') counts['web-route']++;
    }
    return counts;
  }, [items]);

  const seeds: string[] = (
    (data.projects ?? []).find((p: any) => p.name === project)?.config?.targets ?? []
  ).flatMap((t: any) => t.routeSeeds ?? []);
  const unreachedSeeds = legacyRows
    ? seeds.filter(s => !legacyRows.some(r => r.surface === 'web' && r.location === s))
    : [];

  const totalUntested =
    Number(flutterSum.uncovered ?? 0) + Number(apiSum.uncovered ?? 0) + Number(webSum.uncovered ?? 0);

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <h1>Coverage</h1>
          <p className="page-subtitle">
            Track which app screens, backend APIs, and web pages have been checked—and test untested gaps in one click.
          </p>
        </div>
        <div className="page-actions">
          {!projectName && projectList.length > 1 && (
            <select
              aria-label="Project"
              value={project}
              onChange={e => setProject(e.target.value)}
            >
              {projectList.map((p: any) => (
                <option key={p.id} value={p.name}>{p.name}</option>
              ))}
            </select>
          )}
          {tab === 'ledger' && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()} disabled={loading}>
              <IconRefresh size={14} /> {loading ? 'Refreshing…' : 'Refresh'}
            </button>
          )}
        </div>
      </div>

      <div className="tab-bar" role="tablist" aria-label="Coverage sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'ledger'}
          className={'tab-btn' + (tab === 'ledger' ? ' active' : '')}
          onClick={() => setTab('ledger')}
        >
          App &amp; API Coverage
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'matrix'}
          className={'tab-btn' + (tab === 'matrix' ? ' active' : '')}
          onClick={() => setTab('matrix')}
        >
          Device Matrix
        </button>
      </div>

      {tab === 'matrix' ? (
        <Matrix data={data} projectName={project} api={api} openRun={handleOpenRun} embedded />
      ) : (
        <div className="stack">
          {/* 3 Clickable Surface Summary Cards */}
          <div className="grid-3">
            <button
              type="button"
              className={'stat-card stat-clickable' + (surfaceTab === 'flutter-route' ? ' selected' : '')}
              style={surfaceTab === 'flutter-route' ? {borderColor: 'var(--accent)', background: 'var(--accent-soft)'} : undefined}
              onClick={() => setSurfaceTab(surfaceTab === 'flutter-route' ? 'all' : 'flutter-route')}
            >
              <div className="row-between" style={{width: '100%'}}>
                <span className="stat-label">App Screens</span>
                <span className="small-copy muted tabular">
                  {flutterSum.covered ?? 0} / {flutterSum.total ?? 0}
                </span>
              </div>
              <strong className="stat-value">{Number(flutterSum.pct ?? 0).toFixed(1)}%</strong>
              <ProgressBar pct={Number(flutterSum.pct ?? 0)} tone={pctTone(Number(flutterSum.pct ?? 0))} />
              <div className="row-gap" style={{marginTop: '6px'}}>
                <span className="chip chip-ok">{flutterSum.clean ?? 0} working</span>
                <span className="chip">{flutterSum.uncovered ?? 0} untested</span>
                {(flutterSum.error ?? 0) > 0 && <span className="chip chip-bad">{flutterSum.error} errors</span>}
                {(flutterSum.redirected ?? 0) > 0 && <span className="chip chip-warn">{flutterSum.redirected} redirected</span>}
                {(flutterSum.requiresExtra ?? 0) > 0 && <span className="chip">{flutterSum.requiresExtra} need inputs</span>}
              </div>
            </button>

            <button
              type="button"
              className={'stat-card stat-clickable' + (surfaceTab === 'api-op' ? ' selected' : '')}
              style={surfaceTab === 'api-op' ? {borderColor: 'var(--accent)', background: 'var(--accent-soft)'} : undefined}
              onClick={() => setSurfaceTab(surfaceTab === 'api-op' ? 'all' : 'api-op')}
            >
              <div className="row-between" style={{width: '100%'}}>
                <span className="stat-label">Backend APIs</span>
                <span className="small-copy muted tabular">
                  {apiSum.covered ?? 0} / {apiSum.total ?? 0}
                </span>
              </div>
              <strong className="stat-value">{Number(apiSum.pct ?? 0).toFixed(1)}%</strong>
              <ProgressBar pct={Number(apiSum.pct ?? 0)} tone={pctTone(Number(apiSum.pct ?? 0))} />
              <div className="row-gap" style={{marginTop: '6px'}}>
                <span className="chip chip-ok">
                  {(apiSum.ok2xx ?? 0) + (apiSum.validated4xx ?? 0)} working
                </span>
                <span className="chip">{apiSum.uncovered ?? 0} untested</span>
                {(apiSum.defect5xx ?? 0) > 0 && <span className="chip chip-bad">{apiSum.defect5xx} server errors</span>}
                {(apiSum.error ?? 0) > 0 && <span className="chip chip-bad">{apiSum.error} failed</span>}
              </div>
            </button>

            <button
              type="button"
              className={'stat-card stat-clickable' + (surfaceTab === 'web-route' ? ' selected' : '')}
              style={surfaceTab === 'web-route' ? {borderColor: 'var(--accent)', background: 'var(--accent-soft)'} : undefined}
              onClick={() => setSurfaceTab(surfaceTab === 'web-route' ? 'all' : 'web-route')}
            >
              <div className="row-between" style={{width: '100%'}}>
                <span className="stat-label">Web Pages</span>
                <span className="small-copy muted tabular">
                  {webSum.covered ?? 0} / {webSum.total ?? 0}
                </span>
              </div>
              <strong className="stat-value">{Number(webSum.pct ?? 0).toFixed(1)}%</strong>
              <ProgressBar pct={Number(webSum.pct ?? 0)} tone={pctTone(Number(webSum.pct ?? 0))} />
              <div className="row-gap" style={{marginTop: '6px'}}>
                <span className="chip chip-ok">{webSum.covered ?? 0} working</span>
                <span className="chip">{webSum.uncovered ?? 0} untested</span>
                {(webSum.error ?? 0) > 0 && <span className="chip chip-bad">{webSum.error} errors</span>}
              </div>
            </button>
          </div>

          {/* 1-Click Sweep Bar */}
          <div className="card">
            <div className="card-body row-between">
              <div className="stack-sm">
                <strong>Test Untested Gaps</strong>
                <span className="muted small-copy">
                  {totalUntested > 0
                    ? `${totalUntested} items haven't been checked yet. Queue automated sweeps against your local environment.`
                    : 'Run a fresh sweep across your app screens, API endpoints, and web pages.'}
                </span>
              </div>
              <div className="row-gap">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!project || sweeping}
                  onClick={() => void triggerSweep(['api', 'flutter', 'web'], 'Test Untested Gaps')}
                >
                  <IconPlay size={14} /> {sweeping ? 'Starting…' : 'Test Untested Gaps'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!project || sweeping}
                  onClick={() => void triggerSweep(['flutter'], 'Check App Screens')}
                >
                  Check App Screens
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!project || sweeping}
                  onClick={() => void triggerSweep(['api'], 'Check All APIs')}
                >
                  Check APIs
                </button>
              </div>
            </div>
          </div>

          {error && (
            <div className="alert alert-error" role="alert">
              <IconAlert size={16} />
              <span>{error}</span>
            </div>
          )}

          {queuedNotice && (
            <div className={'alert ' + (queuedNotice.jobs.length > 0 ? 'alert-ok' : 'alert-warn')} role="status">
              <IconCheckSquare size={16} />
              <div className="stack-sm">
                <div>
                  <strong>{queuedNotice.label}:</strong>{' '}
                  {queuedNotice.jobs.length > 0 ? (
                    <>
                      started {queuedNotice.jobs.length} test run(s) —{' '}
                      {queuedNotice.jobs.map((j, i) => (
                        <React.Fragment key={j.id || i}>
                          {i > 0 ? ', ' : ''}
                          {j.id ? (
                            <button type="button" className="link-btn mono" onClick={() => handleOpenRun(j.id)}>
                              {j.engine} ({j.id.slice(0, 8)})
                            </button>
                          ) : (
                            <code>{j.engine}</code>
                          )}
                        </React.Fragment>
                      ))}
                    </>
                  ) : (
                    'no sweeps could be started.'
                  )}
                </div>
                {queuedNotice.skipped.length > 0 && (
                  <div className="small-copy">
                    Skipped: {queuedNotice.skipped.map(s => `${s.surface} (${s.reason})`).join(' · ')}
                  </div>
                )}
                {queuedNotice.denied.length > 0 && (
                  <div className="small-copy">
                    Blocked: {queuedNotice.denied.map(d => `${d.surface}/${d.engine} (${d.error})`).join(' · ')}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Filterable Coverage Ledger Table */}
          <div className="card">
            <div className="card-header">
              <div className="row-gap">
                <h2>Coverage Ledger</h2>
                <span className="muted small-copy">
                  {filteredItems.length} matching item{filteredItems.length === 1 ? '' : 's'}
                </span>
              </div>
              <div className="row-gap">
                {(
                  [
                    ['all', `All (${countsBySurface.all})`],
                    ['flutter-route', `Screens (${countsBySurface['flutter-route']})`],
                    ['api-op', `APIs (${countsBySurface['api-op']})`],
                    ['web-route', `Web (${countsBySurface['web-route']})`],
                  ] as [SurfaceFilter, string][]
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={'btn btn-xs ' + (surfaceTab === key ? 'btn-primary' : 'btn-secondary')}
                    onClick={() => setSurfaceTab(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="card-body stack">
              {hasLedger ? (
                <>
                  <div className="filter-bar">
                    <div className="search-wrap">
                      <IconSearch size={15} />
                      <input
                        type="search"
                        placeholder="Search screen, endpoint, HTTP code…"
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                      />
                    </div>

                    <select
                      aria-label="Filter by status"
                      value={statusFilter}
                      onChange={e => setStatusFilter(e.target.value as StatusFilter)}
                    >
                      <option value="all">All statuses</option>
                      <option value="uncovered">Untested</option>
                      <option value="clean-2xx">Working (Clean / 2xx)</option>
                      <option value="4xx">Validated (4xx)</option>
                      <option value="error-5xx">Failing (Error / 5xx)</option>
                      <option value="redirected">Redirected</option>
                      <option value="requires-extra">Needs Inputs</option>
                      <option value="skipped">Skipped</option>
                    </select>
                  </div>

                  {!filteredItems.length ? (
                    <EmptyState
                      title="No items match those filters"
                      body="Clear your search or choose a different surface/status filter."
                    />
                  ) : (
                    <>
                      <Scroll>
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Surface</th>
                              <th>Path / Endpoint</th>
                              <th>Status</th>
                              <th>Response / Detail</th>
                              <th>Hits</th>
                              <th>Last Run</th>
                            </tr>
                          </thead>
                          <tbody>
                            {visibleItems.map(it => (
                              <tr key={`${it.catalogKind}:${it.itemKey}`} className={it.status === 'uncovered' ? 'stale' : ''}>
                                <td>
                                  <span className="chip">{KIND_LABEL[it.catalogKind] ?? it.catalogKind}</span>
                                </td>
                                <td style={{minWidth: '220px'}}>
                                  <code>{it.itemKey}</code>
                                </td>
                                <td>
                                  <Badge value={it.status} label={plainCoverageStatus(it.status)} />
                                </td>
                                <td style={{minWidth: '180px'}}>
                                  <div className="stack-sm">
                                    <div className="row-gap">
                                      {it.lastStatusCode != null ? <code>HTTP {it.lastStatusCode}</code> : null}
                                      {it.durationMs != null ? <span className="muted small-copy">{it.durationMs} ms</span> : null}
                                      {it.lastStatusCode == null && it.durationMs == null && !it.detail?.redirectTo && !it.detail?.error && (
                                        <span className="muted small-copy">{it.source}</span>
                                      )}
                                    </div>
                                    {it.detail?.redirectTo && (
                                      <span className="muted small-copy">Redirected to <code>{String(it.detail.redirectTo)}</code></span>
                                    )}
                                    {it.detail?.error && (
                                      <span className="text-bad small-copy">{String(it.detail.error).slice(0, 140)}</span>
                                    )}
                                  </div>
                                </td>
                                <td className="tabular">{it.hitCount}</td>
                                <td style={{whiteSpace: 'nowrap'}}>
                                  <div className="stack-sm">
                                    <span className="muted small-copy">{ago(it.lastCheckedAt)}</span>
                                    {it.lastJobId && (
                                      <button
                                        type="button"
                                        className="link-btn mono small-copy"
                                        onClick={() => handleOpenRun(it.lastJobId!)}
                                      >
                                        run {it.lastJobId.slice(0, 8)}
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </Scroll>

                      {filteredItems.length > visibleItems.length && (
                        <div className="row-between">
                          <span className="muted small-copy">
                            Showing {visibleItems.length} of {filteredItems.length} items
                          </span>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAll(true)}>
                            Show all {filteredItems.length} items
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </>
              ) : (
                <EmptyState
                  title="No coverage items recorded yet"
                  body='Click "Test Untested Gaps" above to scan your app screens, backend APIs, and web pages.'
                />
              )}
            </div>
          </div>

          {unreachedSeeds.length > 0 && (
            <div className="alert alert-warn">
              <IconAlert size={16} />
              <span>
                {unreachedSeeds.length} seeded web route(s) not visited yet: {unreachedSeeds.slice(0, 10).join(', ')}
                {unreachedSeeds.length > 10 ? '…' : ''}
              </span>
            </div>
          )}

          {legacyRows && legacyRows.length > 0 && (
            <details className="card">
              <summary className="card-header" style={{cursor: 'pointer'}}>
                <span>Visited Screen History ({legacyRows.length} rows)</span>
              </summary>
              <div className="card-body">
                <Scroll>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Surface</th>
                        <th>Screen / Route</th>
                        <th>Profiles</th>
                        <th>Visits</th>
                        <th>Last Checked</th>
                      </tr>
                    </thead>
                    <tbody>
                      {legacyRows.map((r: any) => (
                        <tr
                          key={r.surface + ':' + r.location}
                          className={Date.now() - new Date(r.last_visited).getTime() > 86400_000 ? 'stale' : ''}
                        >
                          <td>{r.surface}</td>
                          <td>
                            <code>{r.location}</code>
                            {r.explorer ? ' · explorer' : ''}
                          </td>
                          <td className="tabular">{r.profiles}</td>
                          <td className="tabular">{r.visits}</td>
                          <td>{ago(r.last_visited)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Scroll>
              </div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

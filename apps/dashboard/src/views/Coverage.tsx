import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {ago, v2Projects} from '../api.ts';
import {Badge, Scroll} from '../components.tsx';

type SurfaceFilter = 'all' | 'flutter-route' | 'api-op' | 'web-route';
type StatusFilter = 'all' | 'uncovered' | 'clean-2xx' | 'error-5xx' | 'redirected' | '4xx' | 'requires-extra' | 'skipped';

const KIND_LABEL: Record<string, string> = {
  'flutter-route': 'Flutter Route',
  'api-op': 'API Op',
  'web-route': 'Web Route',
};

const pctTone = (pct: number) => (pct >= 85 ? 'ok' : pct >= 45 ? 'warn' : 'bad');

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
  api,
  action,
  open,
}: {
  data: any;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  action?: (fn: () => Promise<any>, opts?: {rethrow?: boolean}) => Promise<void> | void;
  open?: (id: string) => void;
}) {
  const v2 = v2Projects(data.projects ?? []);
  const projectList = v2.length ? v2 : (data.projects ?? []);
  const [project, setProject] = useState<string>(projectList[0]?.name ?? '');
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

  useEffect(() => {
    if (!project && projectList[0]?.name) setProject(projectList[0].name);
  }, [projectList.length]);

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
        setError(String((ledRes.reason as Error)?.message ?? 'Could not load coverage ledger'));
      }
      setLegacyRows(legRes.status === 'fulfilled' && Array.isArray(legRes.value) ? legRes.value : []);
    } finally {
      setLoading(false);
    }
  }, [api, project]);

  useEffect(() => {
    setShowAll(false);
    setQueuedNotice(null);
    load();
  }, [load]);

  const triggerSweep = async (surfaces: ('api' | 'flutter' | 'web')[], label: string) => {
    if (!project) return;
    setSweeping(true);
    setError('');
    const exec = async () => {
      const res = await api('/projects/' + encodeURIComponent(project) + '/coverage/sweep', {surfaces});
      const fromQueued = Array.isArray(res?.queued)
        ? res.queued.map((q: any) => ({id: String(q.job?.id ?? q.jobId ?? q.id ?? ''), engine: String(q.engine ?? q.job?.engine ?? 'job')}))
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
      setError(String(e?.message ?? 'Failed to queue coverage sweep'));
    } finally {
      setSweeping(false);
    }
  };

  const summary = ledger?.summary ?? {};
  const flutterSum = summary.flutterRoutes ?? {total: 0, covered: 0, clean: 0, error: 0, redirected: 0, requiresExtra: 0, uncovered: 0, pct: 0};
  const apiSum = summary.apiOps ?? {total: 0, covered: 0, ok2xx: 0, validated4xx: 0, defect5xx: 0, error: 0, uncovered: 0, pct: 0};
  const webSum = summary.webRoutes ?? {total: 0, covered: 0, uncovered: 0, pct: 0};
  const items: NormalizedLedgerItem[] = useMemo(
    () => (Array.isArray(ledger?.items) ? ledger.items.map(normalizeItem) : []),
    [ledger],
  );
  const hasLedger = items.length > 0 || (flutterSum.total + apiSum.total + webSum.total) > 0;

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
        const hay = `${it.itemKey} ${it.source} ${st} ${it.lastStatusCode ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, surfaceTab, statusFilter, search]);

  const visibleItems = showAll ? filteredItems : filteredItems.slice(0, 150);

  const seeds: string[] = (data.projects?.find((p: any) => p.name === project)?.config?.targets ?? []).flatMap((t: any) => t.routeSeeds ?? []);
  const never = legacyRows ? seeds.filter(s => !legacyRows.some(r => r.surface === 'web' && r.location === s)) : [];

  const countsBySurface = useMemo(() => {
    const counts = {all: items.length, 'flutter-route': 0, 'api-op': 0, 'web-route': 0};
    for (const it of items) {
      if (it.catalogKind === 'flutter-route') counts['flutter-route']++;
      else if (it.catalogKind === 'api-op') counts['api-op']++;
      else if (it.catalogKind === 'web-route') counts['web-route']++;
    }
    return counts;
  }, [items]);

  return (
    <section>
      <div className="section-head">
        <div>
          <h1>Full-Catalog Coverage Ledger</h1>
          <p className="muted">
            Unified coverage across every registered Flutter route, live OpenAPI operation, and web route — with one-click sweeps.
          </p>
        </div>
        <div className="filters">
          <label>
            Project
            <select value={project} onChange={e => setProject(e.target.value)}>
              {projectList.map((p: any) => (
                <option key={p.id} value={p.name}>{p.name}</option>
              ))}
            </select>
          </label>
          <button type="button" onClick={load} disabled={loading}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      <article className="sweep-bar">
        <div>
          <strong>Launch Full-Coverage Sweep</strong>
          <small className="muted"> Queue automated exploration &amp; endpoint sweeps against the local environment.</small>
        </div>
        <div className="sweep-actions">
          <button
            type="button"
            className="btn-primary"
            disabled={!project || sweeping}
            onClick={() => triggerSweep(['api'], 'Sweep All API Ops')}
          >
            Sweep All API Ops
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={!project || sweeping}
            onClick={() => triggerSweep(['flutter'], 'Sweep All Flutter Routes')}
          >
            Sweep All Flutter Routes
          </button>
          <button
            type="button"
            className="btn-success"
            disabled={!project || sweeping}
            onClick={() => triggerSweep(['api', 'flutter', 'web'], 'Full Multi-Surface Sweep')}
          >
            Full Multi-Surface Sweep
          </button>
        </div>
      </article>

      {error && <p className="error" role="alert">{error}</p>}
      {queuedNotice && (
        <div className={'banner ' + (queuedNotice.jobs.length > 0 ? 'banner-ok' : '')} role="status">
          <strong>{queuedNotice.label}:</strong>{' '}
          {queuedNotice.jobs.length > 0 ? (
            <>
              queued {queuedNotice.jobs.length} job(s) —{' '}
              {queuedNotice.jobs.map((j, i) => {
                const label = `${j.engine} ${j.id.slice(0, 8)}`;
                return (
                  <React.Fragment key={j.id || i}>
                    {i > 0 ? ', ' : ''}
                    {open && j.id ? (
                      <button type="button" className="link" onClick={() => open(j.id)}>{label}</button>
                    ) : (
                      <code>{label}</code>
                    )}
                  </React.Fragment>
                );
              })}
            </>
          ) : (
            'no jobs queued.'
          )}
          {queuedNotice.skipped.length > 0 && (
            <div className="small-copy">
              Skipped: {queuedNotice.skipped.map(s => `${s.surface} (${s.reason})`).join(' · ')}
            </div>
          )}
          {queuedNotice.denied.length > 0 && (
            <div className="small-copy">
              Denied: {queuedNotice.denied.map(d => `${d.surface}/${d.engine} (${d.error})`).join(' · ')}
            </div>
          )}
        </div>
      )}

      <div className="summary-grid">
        <article
          role="button"
          tabIndex={0}
          aria-pressed={surfaceTab === 'flutter-route'}
          className={'summary-card ' + (surfaceTab === 'flutter-route' ? 'summary-card-active' : '')}
          onClick={() => setSurfaceTab(surfaceTab === 'flutter-route' ? 'all' : 'flutter-route')}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSurfaceTab(surfaceTab === 'flutter-route' ? 'all' : 'flutter-route'); } }}
        >
          <div className="summary-card-top">
            <div>
              <span className="kpi-label">Flutter Routes</span>
              <strong className="kpi-value">{Number(flutterSum.pct ?? 0).toFixed(1)}%</strong>
            </div>
            <span className="kpi-ratio">{flutterSum.covered ?? 0} / {flutterSum.total ?? 0}</span>
          </div>
          <div className="meter" aria-label="Flutter route coverage">
            <div className={'meter-fill ' + pctTone(Number(flutterSum.pct ?? 0))} style={{width: `${Math.min(100, Math.max(0, Number(flutterSum.pct ?? 0)))}%`}} />
          </div>
          <div className="chip-row">
            <span className="chip chip-ok">clean {flutterSum.clean ?? 0}</span>
            <span className="chip chip-warn">redirect {flutterSum.redirected ?? 0}</span>
            <span className="chip">extra {flutterSum.requiresExtra ?? 0}</span>
            <span className={'chip ' + ((flutterSum.error ?? 0) > 0 ? 'chip-bad' : '')}>error {flutterSum.error ?? 0}</span>
            <span className="chip">uncovered {flutterSum.uncovered ?? 0}</span>
          </div>
        </article>

        <article
          role="button"
          tabIndex={0}
          aria-pressed={surfaceTab === 'api-op'}
          className={'summary-card ' + (surfaceTab === 'api-op' ? 'summary-card-active' : '')}
          onClick={() => setSurfaceTab(surfaceTab === 'api-op' ? 'all' : 'api-op')}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSurfaceTab(surfaceTab === 'api-op' ? 'all' : 'api-op'); } }}
        >
          <div className="summary-card-top">
            <div>
              <span className="kpi-label">Live API Operations</span>
              <strong className="kpi-value">{Number(apiSum.pct ?? 0).toFixed(1)}%</strong>
            </div>
            <span className="kpi-ratio">{apiSum.covered ?? 0} / {apiSum.total ?? 0}</span>
          </div>
          <div className="meter" aria-label="Live API operations coverage">
            <div className={'meter-fill ' + pctTone(Number(apiSum.pct ?? 0))} style={{width: `${Math.min(100, Math.max(0, Number(apiSum.pct ?? 0)))}%`}} />
          </div>
          <div className="chip-row">
            <span className="chip chip-ok">2xx {apiSum.ok2xx ?? 0}</span>
            {apiSum.redirected ? <span className="chip chip-warn">3xx {apiSum.redirected}</span> : null}
            <span className="chip chip-info">4xx valid {apiSum.validated4xx ?? 0}</span>
            <span className={'chip ' + ((apiSum.defect5xx ?? 0) > 0 ? 'chip-bad' : '')}>5xx {apiSum.defect5xx ?? 0}</span>
            <span className={'chip ' + ((apiSum.error ?? 0) > 0 ? 'chip-bad' : '')}>err {apiSum.error ?? 0}</span>
            {apiSum.skipped ? <span className="chip">skip {apiSum.skipped}</span> : null}
            <span className="chip">uncovered {apiSum.uncovered ?? 0}</span>
          </div>
        </article>

        <article
          role="button"
          tabIndex={0}
          aria-pressed={surfaceTab === 'web-route'}
          className={'summary-card ' + (surfaceTab === 'web-route' ? 'summary-card-active' : '')}
          onClick={() => setSurfaceTab(surfaceTab === 'web-route' ? 'all' : 'web-route')}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSurfaceTab(surfaceTab === 'web-route' ? 'all' : 'web-route'); } }}
        >
          <div className="summary-card-top">
            <div>
              <span className="kpi-label">Web Routes</span>
              <strong className="kpi-value">{Number(webSum.pct ?? 0).toFixed(1)}%</strong>
            </div>
            <span className="kpi-ratio">{webSum.covered ?? 0} / {webSum.total ?? 0}</span>
          </div>
          <div className="meter" aria-label="Web routes coverage">
            <div className={'meter-fill ' + pctTone(Number(webSum.pct ?? 0))} style={{width: `${Math.min(100, Math.max(0, Number(webSum.pct ?? 0)))}%`}} />
          </div>
          <div className="chip-row">
            <span className="chip chip-ok">covered {webSum.covered ?? 0}</span>
            {webSum.error ? <span className="chip chip-bad">err {webSum.error}</span> : null}
            {webSum.skipped ? <span className="chip">skip {webSum.skipped}</span> : null}
            <span className="chip">uncovered {webSum.uncovered ?? 0}</span>
          </div>
        </article>
      </div>

      {hasLedger ? (
        <>
          <div className="pill-tabs" role="tablist" aria-label="Surface filter">
            {(
              [
                ['all', `All (${countsBySurface.all})`],
                ['flutter-route', `Flutter Routes (${countsBySurface['flutter-route']})`],
                ['api-op', `API Ops (${countsBySurface['api-op']})`],
                ['web-route', `Web Routes (${countsBySurface['web-route']})`],
              ] as [SurfaceFilter, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={surfaceTab === key}
                className={surfaceTab === key ? 'active' : ''}
                onClick={() => setSurfaceTab(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="filters">
            <label>
              Status
              <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as StatusFilter)}>
                <option value="all">All statuses</option>
                <option value="uncovered">Uncovered</option>
                <option value="clean-2xx">Clean / 2xx</option>
                <option value="4xx">Validated 4xx</option>
                <option value="error-5xx">Error / 5xx</option>
                <option value="redirected">Redirected</option>
                <option value="requires-extra">Requires Extra</option>
                <option value="skipped">Skipped</option>
              </select>
            </label>
            <label>
              Search
              <input
                type="search"
                placeholder="Search route, endpoint, source, HTTP code…"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
            </label>
            <small className="muted">
              Showing {visibleItems.length} of {filteredItems.length} matching catalog item(s)
            </small>
          </div>

          <Scroll>
            <table>
              <thead>
                <tr>
                  <th>Surface</th>
                  <th>Catalog Item</th>
                  <th>Status</th>
                  <th>HTTP / Latency</th>
                  <th>Source</th>
                  <th>Hits</th>
                  <th>Last Checked</th>
                </tr>
              </thead>
              <tbody>
                {visibleItems.map(it => (
                  <tr key={`${it.catalogKind}:${it.itemKey}`} className={it.status === 'uncovered' ? 'stale' : ''}>
                    <td><span className="chip">{KIND_LABEL[it.catalogKind] ?? it.catalogKind}</span></td>
                    <td>
                      <code>{it.itemKey}</code>
                      {it.detail?.redirectTo && (
                        <div><small className="muted">→ {String(it.detail.redirectTo)}</small></div>
                      )}
                      {it.detail?.error && (
                        <div><small className="error">{String(it.detail.error).slice(0, 140)}</small></div>
                      )}
                    </td>
                    <td><Badge value={it.status} /></td>
                    <td>
                      {it.lastStatusCode ? <code>{it.lastStatusCode}</code> : <span className="muted">—</span>}
                      {it.durationMs != null ? <small className="muted"> · {it.durationMs} ms</small> : null}
                    </td>
                    <td>
                      <small>{it.source}</small>
                      {open && it.lastJobId && (
                        <div>
                          <button type="button" className="link" onClick={() => open(it.lastJobId!)}>
                            run {it.lastJobId.slice(0, 8)}
                          </button>
                        </div>
                      )}
                    </td>
                    <td>{it.hitCount}</td>
                    <td>{ago(it.lastCheckedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>

          {filteredItems.length > visibleItems.length && (
            <p>
              <button type="button" onClick={() => setShowAll(true)}>
                Show all {filteredItems.length} items
              </button>
            </p>
          )}
          {!filteredItems.length && <p className="muted">No catalog items match the current filters.</p>}
        </>
      ) : (
        <>
          <h2>Visited Screens &amp; Routes (Legacy Coverage)</h2>
          <p className="muted">Catalog coverage ledger is empty for this project. Launch a sweep above to populate every Flutter route, API op, and web route.</p>
        </>
      )}

      {never.length > 0 && (
        <p className="banner">
          {never.length} seeded route(s) never reached: {never.slice(0, 12).join(', ')}
          {never.length > 12 ? '…' : ''}
        </p>
      )}

      {(!hasLedger || (legacyRows && legacyRows.length > 0)) && (
        hasLedger ? (
          <details className="legacy-toggle">
            <summary>Legacy visited-route history ({legacyRows?.length ?? 0} rows)</summary>
            <Scroll>
              <table>
                <thead><tr><th>Surface</th><th>Location</th><th>Profiles</th><th>Visits</th><th>Last visited</th></tr></thead>
                <tbody>
                  {(legacyRows ?? []).map((r: any) => (
                    <tr key={r.surface + r.location} className={Date.now() - new Date(r.last_visited).getTime() > 86400_000 ? 'stale' : ''}>
                      <td>{r.surface}</td>
                      <td><code>{r.location}</code>{r.explorer ? ' · explorer' : ''}</td>
                      <td>{r.profiles}</td>
                      <td>{r.visits}</td>
                      <td>{ago(r.last_visited)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Scroll>
          </details>
        ) : (
          <Scroll>
            <table>
              <thead><tr><th>Surface</th><th>Location</th><th>Profiles</th><th>Visits</th><th>Last visited</th></tr></thead>
              <tbody>
                {(legacyRows ?? []).map((r: any) => (
                  <tr key={r.surface + r.location} className={Date.now() - new Date(r.last_visited).getTime() > 86400_000 ? 'stale' : ''}>
                    <td>{r.surface}</td>
                    <td><code>{r.location}</code>{r.explorer ? ' · explorer' : ''}</td>
                    <td>{r.profiles}</td>
                    <td>{r.visits}</td>
                    <td>{ago(r.last_visited)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )
      )}
    </section>
  );
}

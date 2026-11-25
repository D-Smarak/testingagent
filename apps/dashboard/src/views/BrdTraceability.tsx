import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {ago, v2Projects} from '../api.ts';
import {Badge, Scroll} from '../components.tsx';

const SURFACES = ['android', 'flutter', 'api', 'web', 'websocket', 'infra'] as const;
const SOURCES = ['manifest', 'owner-decision', 'manual'] as const;

function ruleStatus(r: any): string {
  return String(r.status ?? r.latestStatus ?? r.latest_status ?? r.latestOracle?.status ?? 'untested');
}

function ruleOpenCount(r: any): number {
  if (typeof r.openIncidentsCount === 'number') return r.openIncidentsCount;
  if (Array.isArray(r.openIncidents)) return r.openIncidents.length;
  const n = Number(r.openIncidents ?? r.open_incidents ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export function BrdTraceability({
  data,
  api,
  action,
  openIncident,
}: {
  data: any;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  action: (fn: () => Promise<any>) => void;
  openIncident?: (id: string) => void;
}) {
  const v2 = v2Projects(data.projects ?? []);
  const projectList = v2.length ? v2 : (data.projects ?? []);
  const [project, setProject] = useState<string>(projectList[0]?.name ?? '');
  const [rules, setRules] = useState<any[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');

  // Filters
  const [category, setCategory] = useState('all');
  const [surface, setSurface] = useState('all');
  const [source, setSource] = useState('all');
  const [query, setQuery] = useState('');

  // Add Product / BRD Rule form
  const [showAdd, setShowAdd] = useState(false);
  const [ruleKey, setRuleKey] = useState('');
  const [title, setTitle] = useState('');
  const [formCategory, setFormCategory] = useState('general');
  const [formSurface, setFormSurface] = useState<string>('android');
  const [requirement, setRequirement] = useState('');
  const [oracleId, setOracleId] = useState('');
  const [citation, setCitation] = useState('');

  useEffect(() => {
    if (!project && projectList[0]?.name) setProject(projectList[0].name);
  }, [projectList.length]);

  const load = useCallback(async () => {
    if (!project) return;
    setLoading(true);
    setLoadError('');
    try {
      const res = await api('/projects/' + encodeURIComponent(project) + '/brd');
      setRules(Array.isArray(res?.rules) ? res.rules : Array.isArray(res) ? res : []);
    } catch (e: any) {
      setLoadError(String(e?.message ?? 'Could not load BRD rules'));
      setRules([]);
    } finally {
      setLoading(false);
    }
  }, [api, project]);

  useEffect(() => {
    load();
  }, [load]);

  const allRules = rules ?? [];

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const r of allRules) if (r.category) set.add(String(r.category));
    return [...set].sort();
  }, [allRules]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allRules.filter(r => {
      if (category !== 'all' && r.category !== category) return false;
      if (surface !== 'all' && r.surface !== surface) return false;
      if (source !== 'all' && r.source !== source) return false;
      if (q) {
        const hay = [r.rule_key, r.title, r.category, r.requirement, r.oracle_id, r.citation, r.surface, ruleStatus(r)]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allRules, category, surface, source, query]);

  const stats = useMemo(() => {
    let passing = 0;
    let failing = 0;
    let ownerLocked = 0;
    let openIncidents = 0;
    for (const r of allRules) {
      const st = ruleStatus(r).toLowerCase();
      if (st === 'passed' || st === 'passing' || st === 'pass') passing++;
      if (st === 'failed' || st === 'failing' || st === 'fail') failing++;
      if (r.source === 'owner-decision') ownerLocked++;
      openIncidents += ruleOpenCount(r);
    }
    return {total: allRules.length, passing, failing, ownerLocked, openIncidents};
  }, [allRules]);

  const submitRule = (e: React.FormEvent) => {
    e.preventDefault();
    if (!project) return;
    action(async () => {
      await api('/projects/' + encodeURIComponent(project) + '/brd', {
        ruleKey: ruleKey.trim(),
        title: title.trim(),
        category: formCategory.trim() || 'general',
        requirement: requirement.trim(),
        citation: citation.trim() || undefined,
        oracleId: oracleId.trim() || undefined,
        surface: formSurface,
      });
      setNotice(`Saved permanent product rule "${ruleKey.trim()}"`);
      setRuleKey('');
      setTitle('');
      setRequirement('');
      setOracleId('');
      setCitation('');
      setShowAdd(false);
      await load();
    });
  };

  return (
    <section>
      <div className="section-head">
        <div>
          <h1>Product &amp; BRD Traceability</h1>
          <p className="muted">
            Every locked business rule mapped to its automated oracle, live verification status, open defects, and citation.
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
          <button type="button" className="btn-primary" onClick={() => setShowAdd(v => !v)}>
            {showAdd ? 'Close Rule Form' : '+ Add Product / BRD Rule'}
          </button>
          <button type="button" onClick={load} disabled={loading}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {notice && <p className="banner banner-ok" role="status">{notice}</p>}
      {loadError && <p className="error" role="alert">{loadError}</p>}

      <div className="kpi-grid">
        <article className="kpi-card">
          <span className="kpi-label">Locked Rules</span>
          <strong className="kpi-value">{stats.total}</strong>
          <small className="muted">{stats.ownerLocked} locked via owner decisions</small>
        </article>
        <article className="kpi-card">
          <span className="kpi-label">Verified Passing</span>
          <strong className="kpi-value text-ok">{stats.passing}</strong>
          <small className="muted">Latest oracle check clean</small>
        </article>
        <article className="kpi-card">
          <span className="kpi-label">Failing Rules</span>
          <strong className={'kpi-value ' + (stats.failing > 0 ? 'text-bad' : 'text-ok')}>{stats.failing}</strong>
          <small className="muted">Latest oracle check failed or open defect</small>
        </article>
        <article className="kpi-card">
          <span className="kpi-label">Open Linked Incidents</span>
          <strong className={'kpi-value ' + (stats.openIncidents > 0 ? 'text-warn' : 'text-ok')}>{stats.openIncidents}</strong>
          <small className="muted">Active findings mapped to BRD rules</small>
        </article>
      </div>

      {showAdd && (
        <article className="launcher-panel">
          <h2>Add Product / BRD Rule</h2>
          <p className="muted">Lock a business rule directly from the dashboard so future exploration and triage evaluate against it.</p>
          <form onSubmit={submitRule} className="form-grid">
            <label>
              Rule Key
              <input
                required
                pattern="[A-Za-z0-9][A-Za-z0-9._-]{1,60}"
                placeholder="e.g. BRD-101"
                value={ruleKey}
                onChange={e => setRuleKey(e.target.value)}
              />
            </label>
            <label>
              Title
              <input
                required
                minLength={3}
                maxLength={200}
                placeholder="Short human-readable rule title"
                value={title}
                onChange={e => setTitle(e.target.value)}
              />
            </label>
            <label>
              Category
              <input
                required
                list="brd-categories"
                placeholder="pricing, auth, checkout, general"
                value={formCategory}
                onChange={e => setFormCategory(e.target.value)}
              />
              <datalist id="brd-categories">
                {['general', 'auth', 'pricing', 'checkout', 'navigation', 'compliance', 'security', 'performance', ...categories]
                  .filter((v, i, a) => a.indexOf(v) === i)
                  .map(c => (
                    <option key={c} value={c} />
                  ))}
              </datalist>
            </label>
            <label>
              Surface
              <select value={formSurface} onChange={e => setFormSurface(e.target.value)}>
                {SURFACES.map(s => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
            </label>
            <label>
              Oracle ID (optional)
              <input
                placeholder="e.g. vat-discount-check"
                value={oracleId}
                onChange={e => setOracleId(e.target.value)}
              />
            </label>
            <label>
              Citation (optional)
              <input
                placeholder="e.g. Product Spec §4.2 or Owner Decision"
                value={citation}
                onChange={e => setCitation(e.target.value)}
              />
            </label>
            <label className="form-full">
              Requirement
              <textarea
                required
                minLength={5}
                maxLength={1200}
                rows={3}
                placeholder="Describe the exact expected behavior in plain English…"
                value={requirement}
                onChange={e => setRequirement(e.target.value)}
              />
            </label>
            <div className="form-actions">
              <button type="submit" className="btn-primary">Save Product Rule</button>
              <button type="button" className="btn-ghost" onClick={() => setShowAdd(false)}>Cancel</button>
            </div>
          </form>
        </article>
      )}

      <div className="filters">
        <label>
          Category
          <select value={category} onChange={e => setCategory(e.target.value)}>
            <option value="all">All categories</option>
            {categories.map(c => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </label>
        <label>
          Surface
          <select value={surface} onChange={e => setSurface(e.target.value)}>
            <option value="all">All surfaces</option>
            {SURFACES.map(s => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>
          Source
          <select value={source} onChange={e => setSource(e.target.value)}>
            <option value="all">All sources</option>
            {SOURCES.map(s => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>
          Search
          <input
            type="search"
            placeholder="Filter rule key, title, oracle, citation…"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
        </label>
      </div>

      {loading && rules === null ? (
        <p className="muted">Loading BRD traceability rules…</p>
      ) : !filtered.length ? (
        <p className="muted">
          {allRules.length
            ? 'No BRD rules match the current filters.'
            : 'No BRD rules registered for this project yet. Click "+ Add Product / BRD Rule" to add one.'}
        </p>
      ) : (
        <Scroll>
          <table>
            <thead>
              <tr>
                <th>Rule</th>
                <th>Title &amp; Requirement</th>
                <th>Category / Surface</th>
                <th>Oracle ID</th>
                <th>Latest Status</th>
                <th>Open Incidents</th>
                <th>Source</th>
                <th>Citation &amp; Checked</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r: any) => {
                const latest = ruleStatus(r);
                const openCount = ruleOpenCount(r);
                const linkedIncs: any[] = Array.isArray(r.openIncidents) ? r.openIncidents : [];
                const checkedAt = r.lastCheckedAt ?? r.last_checked_at;
                return (
                  <tr key={r.id ?? r.rule_key}>
                    <td><code>{r.rule_key}</code></td>
                    <td>
                      <strong>{r.title}</strong>
                      <div className="muted small-copy">{r.requirement}</div>
                      {r.latestOracle?.summary && (
                        <div className="small-copy"><small>Oracle: {r.latestOracle.summary}</small></div>
                      )}
                    </td>
                    <td>
                      <span className="chip">{r.category || 'general'}</span>{' '}
                      <span className="chip">{r.surface || 'android'}</span>
                    </td>
                    <td>{r.oracle_id ? <code>{r.oracle_id}</code> : <span className="muted">—</span>}</td>
                    <td><Badge value={latest} /></td>
                    <td>
                      <span className={'badge ' + (openCount > 0 ? 'failed' : 'passed')}>
                        {openCount}
                      </span>
                      {openIncident && linkedIncs.length > 0 && (
                        <div className="small-copy">
                          {linkedIncs.slice(0, 2).map((inc: any) => (
                            <div key={inc.id}>
                              <button type="button" className="link" onClick={() => openIncident(inc.id)}>
                                {inc.severity} · {String(inc.title ?? '').slice(0, 42)}
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </td>
                    <td><Badge value={r.source || 'manual'} /></td>
                    <td>
                      <div className="small-copy">{r.citation || <span className="muted">—</span>}</div>
                      {checkedAt && <small className="muted">Checked {ago(checkedAt)}</small>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Scroll>
      )}
    </section>
  );
}

import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {ago, humanSurface, v2Projects} from '../api.ts';
import {Badge, EmptyState, Modal, Severity, StatCard} from '../components.tsx';
import {IconAlert, IconCheckSquare, IconRefresh, IconSearch} from '../icons.tsx';

const SURFACES = [
  {id: 'android', label: 'Mobile App (android)'},
  {id: 'flutter', label: 'Flutter Widget (flutter)'},
  {id: 'api', label: 'Backend API (api)'},
  {id: 'web', label: 'Web App (web)'},
  {id: 'websocket', label: 'Real-Time (websocket)'},
  {id: 'infra', label: 'Security & Infra (infra)'},
] as const;

function ruleStatus(r: any): string {
  return String(r.status ?? r.latestStatus ?? r.latest_status ?? r.latestOracle?.status ?? 'untested').toLowerCase();
}

function plainRuleStatus(st: string): string {
  switch (st) {
    case 'passing':
    case 'passed':
    case 'pass':
      return 'Passing';
    case 'failing':
    case 'failed':
    case 'fail':
      return 'Failing';
    case 'needs-decision':
    case 'needs_decision':
      return 'Needs Review';
    case 'blocked':
      return 'Blocked';
    case 'untested':
      return 'Untested';
    default:
      return st;
  }
}

function plainSourceLabel(src?: string): string {
  switch (src) {
    case 'owner-decision':
      return 'Owner Rule';
    case 'manifest':
      return 'Spec Sheet';
    case 'manual':
      return 'Added in Studio';
    default:
      return src || 'Manual';
  }
}

function ruleOpenCount(r: any): number {
  if (typeof r.openIncidentsCount === 'number') return r.openIncidentsCount;
  if (Array.isArray(r.openIncidents)) return r.openIncidents.length;
  const n = Number(r.openIncidents ?? r.open_incidents ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function slugRuleKeyFromTitle(title: string): string {
  const stem = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 46);
  return stem.length >= 2 ? `rule-${stem}` : '';
}

export function BrdTraceability({
  data,
  projectName,
  api,
  action,
  openIncident,
}: {
  data: any;
  projectName?: string;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  action: (fn: () => Promise<any>, opts?: {rethrow?: boolean}) => Promise<void> | void;
  openIncident?: (id: string) => void;
}) {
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

  const [rules, setRules] = useState<any[] | null>(null);
  const [summary, setSummary] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');

  // Filters
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'passing' | 'failing' | 'needs-decision' | 'blocked' | 'untested'>('all');
  const [surface, setSurface] = useState('all');

  // Add Business Rule Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [requirement, setRequirement] = useState('');
  const [formCategory, setFormCategory] = useState('general');
  const [formSurface, setFormSurface] = useState<string>('android');
  const [customRuleKey, setCustomRuleKey] = useState('');
  const [citation, setCitation] = useState('');
  const [oracleId, setOracleId] = useState('');
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!project) return;
    setLoading(true);
    setLoadError('');
    try {
      const res = await api('/projects/' + encodeURIComponent(project) + '/brd');
      setSummary(res?.summary ?? null);
      setRules(Array.isArray(res?.rules) ? res.rules : Array.isArray(res) ? res : []);
    } catch (e: any) {
      setLoadError(String(e?.message ?? 'Could not load business rules'));
      setRules([]);
    } finally {
      setLoading(false);
    }
  }, [api, project]);

  useEffect(() => {
    void load();
  }, [load]);

  const allRules = rules ?? [];

  const categories = useMemo(() => {
    const set = new Set<string>(['general', 'auth', 'pricing', 'checkout', 'navigation', 'compliance', 'security', 'performance']);
    for (const r of allRules) if (r.category) set.add(String(r.category));
    return [...set].sort();
  }, [allRules]);

  const stats = useMemo(() => {
    let passing = 0;
    let failing = 0;
    let needsDecision = 0;
    let untested = 0;
    let ownerLocked = 0;
    for (const r of allRules) {
      const st = ruleStatus(r);
      if (st === 'passing' || st === 'passed' || st === 'pass') passing++;
      else if (st === 'failing' || st === 'failed' || st === 'fail') failing++;
      else if (st === 'needs-decision' || st === 'needs_decision') needsDecision++;
      else if (st === 'untested') untested++;
      if (r.source === 'owner-decision') ownerLocked++;
    }
    return {
      total: Number(summary?.total ?? allRules.length),
      passing: Number(summary?.passing ?? passing),
      failing: Number(summary?.failing ?? failing),
      needsDecision: Number(summary?.needsDecision ?? needsDecision),
      untested: Number(summary?.untested ?? untested),
      ownerLocked,
    };
  }, [allRules, summary]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allRules.filter(r => {
      const st = ruleStatus(r);
      if (statusFilter !== 'all') {
        if (statusFilter === 'passing' && !['passing', 'passed', 'pass'].includes(st)) return false;
        if (statusFilter === 'failing' && !['failing', 'failed', 'fail'].includes(st)) return false;
        if (statusFilter === 'needs-decision' && !['needs-decision', 'needs_decision'].includes(st)) return false;
        if (statusFilter === 'blocked' && st !== 'blocked') return false;
        if (statusFilter === 'untested' && st !== 'untested') return false;
      }
      if (surface !== 'all' && r.surface !== surface) return false;
      if (q) {
        const hay = [r.rule_key, r.title, r.category, r.requirement, r.oracle_id, r.citation, r.surface, st]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allRules, statusFilter, surface, query]);

  const autoRuleKey = useMemo(() => {
    const slug = slugRuleKeyFromTitle(title);
    return slug || 'rule-custom';
  }, [title]);

  const effectiveRuleKey = customRuleKey.trim() || autoRuleKey;

  const resetModal = () => {
    setTitle('');
    setRequirement('');
    setFormCategory('general');
    setFormSurface('android');
    setCustomRuleKey('');
    setCitation('');
    setOracleId('');
    setFormError('');
  };

  const submitRule = (e: React.FormEvent) => {
    e.preventDefault();
    if (!project) return;
    setFormError('');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,60}$/.test(effectiveRuleKey)) {
      setFormError('Rule Key must be 2–61 characters starting with a letter or number (letters, numbers, ., _, -).');
      return;
    }
    setSaving(true);
    void Promise.resolve(
      action(
        async () => {
          await api('/projects/' + encodeURIComponent(project) + '/brd', {
            ruleKey: effectiveRuleKey,
            title: title.trim(),
            category: formCategory.trim() || 'general',
            requirement: requirement.trim(),
            citation: citation.trim() || undefined,
            oracleId: oracleId.trim() || undefined,
            surface: formSurface,
          });
          setNotice(`Saved business rule "${title.trim()}" (${effectiveRuleKey}).`);
          resetModal();
          setModalOpen(false);
          await load();
        },
        {rethrow: true},
      ),
    )
      .catch(err => setFormError(String((err as Error)?.message ?? err)))
      .finally(() => setSaving(false));
  };

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <h1>Business Rules</h1>
          <p className="page-subtitle">
            Your product expectations in plain English—linked directly to automated checks, citations, and open bugs.
          </p>
        </div>
        <div className="page-actions">
          {!projectName && projectList.length > 1 && (
            <select aria-label="Project" value={project} onChange={e => setProject(e.target.value)}>
              {projectList.map((p: any) => (
                <option key={p.id} value={p.name}>{p.name}</option>
              ))}
            </select>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()} disabled={loading}>
            <IconRefresh size={14} /> {loading ? 'Refreshing…' : 'Refresh'}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setFormError('');
              setModalOpen(true);
            }}
          >
            + Add Business Rule
          </button>
        </div>
      </div>

      {notice && (
        <div className="alert alert-ok" role="status">
          <IconCheckSquare size={16} />
          <span>{notice}</span>
        </div>
      )}

      {loadError && (
        <div className="alert alert-error" role="alert">
          <IconAlert size={16} />
          <span>{loadError}</span>
        </div>
      )}

      {/* Top KPI Stat Grid */}
      <div className="stat-grid">
        <StatCard
          label="Total Rules"
          value={stats.total}
          meta={`${stats.ownerLocked} locked by owner`}
          onClick={() => setStatusFilter('all')}
        />
        <StatCard
          label="Passing"
          value={stats.passing}
          meta="Latest automated check passed"
          tone="ok"
          onClick={() => setStatusFilter(statusFilter === 'passing' ? 'all' : 'passing')}
        />
        <StatCard
          label="Failing"
          value={stats.failing}
          meta="Failed check or linked open bug"
          tone={stats.failing > 0 ? 'bad' : 'ok'}
          onClick={() => setStatusFilter(statusFilter === 'failing' ? 'all' : 'failing')}
        />
        <StatCard
          label="Needs Review"
          value={stats.needsDecision}
          meta="Waiting on owner confirmation"
          tone={stats.needsDecision > 0 ? 'warn' : 'default'}
          onClick={() => setStatusFilter(statusFilter === 'needs-decision' ? 'all' : 'needs-decision')}
        />
        <StatCard
          label="Untested"
          value={stats.untested}
          meta="No recent automated check"
          onClick={() => setStatusFilter(statusFilter === 'untested' ? 'all' : 'untested')}
        />
      </div>

      {/* Filter Bar & Rules List */}
      <section className="card">
        <div className="card-header">
          <div className="row-gap">
            <h2>Rules ({filtered.length})</h2>
            {statusFilter !== 'all' && (
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setStatusFilter('all')}>
                Clear status filter
              </button>
            )}
          </div>
        </div>

        <div className="card-body stack">
          <div className="filter-bar">
            <div className="search-wrap">
              <IconSearch size={15} />
              <input
                type="search"
                placeholder="Search title, requirement, rule ID, citation…"
                value={query}
                onChange={e => setQuery(e.target.value)}
              />
            </div>

            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value as any)}
            >
              <option value="all">All statuses</option>
              <option value="passing">Passing</option>
              <option value="failing">Failing</option>
              <option value="needs-decision">Needs Review</option>
              <option value="blocked">Blocked</option>
              <option value="untested">Untested</option>
            </select>

            <select
              aria-label="Filter by area"
              value={surface}
              onChange={e => setSurface(e.target.value)}
            >
              <option value="all">All areas</option>
              {SURFACES.map(s => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>

          {loading && rules === null ? (
            <p className="muted">Loading business rules…</p>
          ) : !filtered.length ? (
            <EmptyState
              title={allRules.length ? 'No rules match those filters' : 'No business rules added yet'}
              body={
                allRules.length
                  ? 'Clear or adjust your filters to see all registered product rules.'
                  : 'Add your first plain-English business rule so automated checks and bug triage enforce it.'
              }
              action={
                !allRules.length && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => setModalOpen(true)}>
                    + Add Business Rule
                  </button>
                )
              }
            />
          ) : (
            <div className="stack-sm">
              {filtered.map((r: any) => {
                const st = ruleStatus(r);
                const openCount = ruleOpenCount(r);
                const linkedIncs: any[] = Array.isArray(r.openIncidents) ? r.openIncidents : [];
                const checkedAt = r.lastCheckedAt ?? r.last_checked_at;
                return (
                  <article key={r.id ?? r.rule_key} className="card-subtle stack-sm">
                    <div className="row-between">
                      <div className="row-gap min-w-0">
                        <Badge value={st} label={plainRuleStatus(st)} />
                        <strong style={{fontSize: '14px'}}>{r.title}</strong>
                      </div>
                      <div className="row-gap">
                        <span className="chip">{humanSurface(r.surface)}</span>
                        {r.category && <span className="chip">{r.category}</span>}
                        <span className="chip chip-info">{plainSourceLabel(r.source)}</span>
                        {openCount > 0 && (
                          <span className="badge badge-failed">{openCount} open bug{openCount === 1 ? '' : 's'}</span>
                        )}
                      </div>
                    </div>

                    <p style={{color: 'var(--ink-secondary)'}}>{r.requirement}</p>

                    <div className="row-between small-copy muted">
                      <div className="row-gap">
                        {r.citation && (
                          <span>
                            Citation: <strong>{r.citation}</strong>
                          </span>
                        )}
                        {checkedAt && <span>Last checked {ago(checkedAt)}</span>}
                        {!checkedAt && <span>Not checked yet</span>}
                      </div>

                      {linkedIncs.length > 0 && openIncident && (
                        <div className="row-gap">
                          {linkedIncs.slice(0, 3).map((inc: any) => (
                            <button
                              key={inc.id}
                              type="button"
                              className="btn btn-secondary btn-xs"
                              onClick={() => openIncident(inc.id)}
                            >
                              <Severity value={inc.severity} />
                              <span className="truncate" style={{maxWidth: '220px'}}>
                                {inc.title}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <details className="small-copy muted">
                      <summary style={{cursor: 'pointer'}}>Technical details ({r.rule_key})</summary>
                      <div className="row-gap" style={{marginTop: '6px'}}>
                        <span>
                          Rule Key: <code>{r.rule_key}</code>
                        </span>
                        {r.oracle_id && (
                          <span>
                            Automated Check ID: <code>{r.oracle_id}</code>
                          </span>
                        )}
                        {r.latestOracle?.summary && <span>Latest check note: {r.latestOracle.summary}</span>}
                      </div>
                    </details>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Add Business Rule Modal */}
      <Modal
        open={modalOpen}
        title="Add Business Rule"
        subtitle="Describe what your product should do in plain English so automated runs verify it."
        onClose={() => setModalOpen(false)}
        width={560}
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setModalOpen(false)}>
              Cancel
            </button>
            <button type="submit" form="brd-add-rule-form" className="btn btn-primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save Business Rule'}
            </button>
          </>
        }
      >
        <form id="brd-add-rule-form" onSubmit={submitRule} className="stack">
          {formError && (
            <div className="alert alert-error" role="alert">
              <IconAlert size={16} />
              <span>{formError}</span>
            </div>
          )}

          <label className="field">
            Rule Title
            <input
              required
              minLength={3}
              maxLength={200}
              placeholder="e.g. Discounted cart totals apply tax only to eligible sellers"
              value={title}
              onChange={e => setTitle(e.target.value)}
            />
            <span className="field-hint">
              Auto Rule Key: <code>{effectiveRuleKey}</code>
            </span>
          </label>

          <label className="field">
            What should happen (Requirement)
            <textarea
              required
              minLength={5}
              maxLength={1200}
              rows={3}
              placeholder="Describe the expected behavior clearly in plain English…"
              value={requirement}
              onChange={e => setRequirement(e.target.value)}
            />
          </label>

          <div className="grid-2">
            <label className="field">
              Category
              <select value={formCategory} onChange={e => setFormCategory(e.target.value)}>
                {categories.map(c => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </label>

            <label className="field">
              Area / Surface
              <select value={formSurface} onChange={e => setFormSurface(e.target.value)}>
                {SURFACES.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <details className="card-subtle">
            <summary style={{cursor: 'pointer', fontWeight: 600, fontSize: '13px'}}>
              Optional Technical Details
            </summary>
            <div className="stack" style={{marginTop: '12px'}}>
              <label className="field">
                Rule Key (override)
                <input
                  pattern="[A-Za-z0-9][A-Za-z0-9._-]{1,60}"
                  placeholder={autoRuleKey}
                  value={customRuleKey}
                  onChange={e => setCustomRuleKey(e.target.value)}
                />
              </label>

              <label className="field">
                Document Citation
                <input
                  placeholder="e.g. Product Spec §4.2 or Owner Decision"
                  value={citation}
                  onChange={e => setCitation(e.target.value)}
                />
              </label>

              <label className="field">
                Automated Check ID
                <input
                  placeholder="e.g. vat-discount-check"
                  value={oracleId}
                  onChange={e => setOracleId(e.target.value)}
                />
              </label>
            </div>
          </details>
        </form>
      </Modal>
    </div>
  );
}

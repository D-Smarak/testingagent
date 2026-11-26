import React, {useEffect, useMemo, useState} from 'react';
import {Search, Sparkles} from 'lucide-react';
import {ago, humanSurface} from '../api.ts';
import {Severity} from '../components.tsx';

/**
 * Findings: every confirmed issue and open decision for the project in one table — search, group by and filter chips.
 * Rows open the detail drawer; "Export for agent" hands the list to a coding agent.
 */
type Api = (url: string, body?: unknown, method?: string) => Promise<any>;
type Row = {id: string; kind: 'issue' | 'decision'; title: string; severity: string | null; triage: string; platform: string; session: string | null; reported: string};
const TRIAGE: Record<string, string> = {detected: 'Needs review', verified: 'Confirmed', resolved: 'Resolved', dismissed: 'Dismissed', open: 'Needs decision', answered: 'Decided'};
const DATE: Record<string, number> = {'24h': 1, '7d': 7, '30d': 30};

export function Findings({data, projectName, api, openIncident, openExport}: {data: any; projectName: string; api: Api; openIncident: (id: string) => void; openExport: () => void}) {
  const project = (data.projects ?? []).find((p: any) => p.name === projectName);
  const [incidents, setIncidents] = useState<any[]>(data.incidents ?? []);
  const [cards, setCards] = useState<any[]>([]);
  const [q, setQ] = useState('');
  const [triage, setTriage] = useState('Needs review');
  const [severity, setSeverity] = useState('');
  const [platform, setPlatform] = useState('');
  const [date, setDate] = useState('');
  const [groupBy, setGroupBy] = useState<'none' | 'severity' | 'platform' | 'triage'>('none');

  useEffect(() => {
    api('/incidents').then(setIncidents).catch(() => undefined);
    if (projectName) api(`/projects/${projectName}/open-bugs?limit=100`).then(r => setCards(r.decisionCards ?? [])).catch(() => setCards([]));
  }, [projectName, data.incidents?.length]);

  const rows: Row[] = useMemo(() => [
    ...incidents.filter(i => !project || i.project_id === project.id).map(i => ({id: i.id, kind: 'issue' as const, title: i.title, severity: i.severity ?? null,
      triage: TRIAGE[i.status] ?? i.status, platform: humanSurface(i.surface), session: i.last_job_id ?? i.job_id ?? null, reported: i.last_seen_at ?? i.updated_at})),
    ...cards.map(c => ({id: c.id, kind: 'decision' as const, title: c.title, severity: null, triage: TRIAGE[c.status] ?? 'Needs decision', platform: 'Decision', session: null, reported: c.created_at})),
  ], [incidents, cards, project?.id]);

  const shown = rows.filter(r => (!q || r.title.toLowerCase().includes(q.toLowerCase()))
    && (!triage || r.triage === triage) && (!severity || r.severity === severity) && (!platform || r.platform === platform)
    && (!date || Date.now() - new Date(r.reported).getTime() <= DATE[date] * 86_400_000))
    .sort((a, b) => String(a.severity ?? 'P9').localeCompare(String(b.severity ?? 'P9')) || b.reported.localeCompare(a.reported));
  const groups = groupBy === 'none' ? [['', shown] as const] : [...shown.reduce((m, r) => {
    const k = groupBy === 'severity' ? r.severity ?? 'No severity' : groupBy === 'platform' ? r.platform : r.triage;
    m.set(k, [...(m.get(k) ?? []), r]);
    return m;
  }, new Map<string, Row[]>())].sort((a, b) => a[0].localeCompare(b[0]));
  const counts = (k: string) => rows.filter(r => r.triage === k).length;
  const platforms = [...new Set(rows.map(r => r.platform))].sort();

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="m-0 mr-auto text-xl font-semibold">Findings</h1>
        <button type="button" className="btn btn-secondary btn-sm" onClick={openExport}><Sparkles size={14} /> Export for agent</button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="search-wrap" style={{flex: '1 1 260px', maxWidth: 460}}>
          <Search size={15} className="ico" aria-hidden />
          <input type="search" placeholder="Search findings…" value={q} onChange={e => setQ(e.target.value)} aria-label="Search findings" />
        </label>
        <label className="filter-chip">Group by
          <select aria-label="Group by" value={groupBy} onChange={e => setGroupBy(e.target.value as any)}>
            <option value="none">None</option><option value="severity">Severity</option><option value="platform">Platform</option><option value="triage">Triage</option>
          </select>
        </label>
        <label className="filter-chip">Triage is
          <select aria-label="Triage" value={triage} onChange={e => setTriage(e.target.value)}>
            <option value="">Any</option>
            {['Needs review', 'Confirmed', 'Needs decision', 'Resolved', 'Dismissed'].map(t => <option key={t} value={t}>{t} ({counts(t)})</option>)}
          </select>
        </label>
        <label className="filter-chip">Severity
          <select aria-label="Severity" value={severity} onChange={e => setSeverity(e.target.value)}>
            <option value="">Any</option>{['P0', 'P1', 'P2', 'P3'].map(s => <option key={s}>{s}</option>)}
          </select>
        </label>
        <label className="filter-chip">Platform
          <select aria-label="Platform" value={platform} onChange={e => setPlatform(e.target.value)}>
            <option value="">Any</option>{platforms.map(p => <option key={p}>{p}</option>)}
          </select>
        </label>
        <label className="filter-chip">Date
          <select aria-label="Date" value={date} onChange={e => setDate(e.target.value)}>
            <option value="">Any time</option><option value="24h">Last 24 hours</option><option value="7d">Last 7 days</option><option value="30d">Last 30 days</option>
          </select>
        </label>
      </div>
      <div className="card" style={{padding: 0, overflowX: 'auto'}}>
        <table className="data-table">
          <thead><tr><th>Finding</th><th>Severity</th><th>Triage</th><th>Platform</th><th>Session</th><th>Reported</th></tr></thead>
          {groups.map(([label, list]) => (
            <tbody key={label || 'all'}>
              {label && <tr><td colSpan={6} className="muted text-xs font-semibold uppercase tracking-wide">{label} · {list.length}</td></tr>}
              {list.map(r => (
                <tr key={r.kind + r.id} className="clickable" onClick={() => r.kind === 'issue' && openIncident(r.id)} tabIndex={0}
                  onKeyDown={e => { if (e.key === 'Enter' && r.kind === 'issue') openIncident(r.id); }}>
                  <td style={{maxWidth: 520}}>{r.title}</td>
                  <td>{r.severity ? <Severity value={r.severity} /> : <span className="muted">—</span>}</td>
                  <td><span className={`pill ${r.triage === 'Resolved' ? 'ok' : r.triage === 'Needs review' || r.triage === 'Needs decision' ? 'warn' : r.triage === 'Confirmed' ? 'bad' : ''}`}>{r.triage}</span></td>
                  <td>{r.platform}</td>
                  <td>{r.session ? <code className="text-xs">{r.session.slice(0, 8)}</code> : <span className="muted">—</span>}</td>
                  <td className="muted tnum text-sm">{ago(r.reported)}</td>
                </tr>
              ))}
            </tbody>
          ))}
        </table>
        {!shown.length && (
          <div className="empty-state" style={{padding: 32}}>
            {rows.length ? 'No findings match these filters.' : 'No findings yet. Start a session and anything TestingAgent confirms will show up here.'}
          </div>
        )}
      </div>
      <div className="muted text-sm">{shown.length} finding{shown.length === 1 ? '' : 's'}</div>
    </div>
  );
}

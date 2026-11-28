import React, {useEffect, useState} from 'react';
import {Download} from 'lucide-react';

/**
 * Usage (Momentic Settings → Usage): sessions, test steps, device/browser minutes and model calls over a date range,
 * per day, with CSV download. Free-only model routing means cost normally stays $0 — it is still shown.
 */
type Api = (url: string, body?: unknown, method?: string) => Promise<any>;
const RANGES: Record<string, number> = {'7d': 7, '30d': 30, '90d': 90};
const VIEWS = {execution: 'Test execution', models: 'AI models'} as const;

function csv(rows: any[], cols: string[]) {
  return [cols.join(','), ...rows.map(r => cols.map(c => JSON.stringify(r[c] ?? '')).join(','))].join('\n');
}
function download(name: string, text: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], {type: 'text/csv'}));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** One-series bar chart: one hue, thin bars with a 2px gap, rounded data-end, recessive axis, hover tooltip per bar. */
function Bars({series, field, label, unit}: {series: any[]; field: string; label: string; unit: string}) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...series.map(d => d[field]));
  const W = 640, H = 160, pad = 24, bw = (W - pad) / series.length;
  const ticks = [0, Math.ceil(max / 2), max];
  return (
    <div className="card" style={{padding: 16}}>
      <div className="flex items-center gap-2">
        <h3 className="m-0 text-base font-semibold">{label}</h3>
        <span className="muted text-sm tnum ml-auto">{hover === null ? `${series.reduce((n, d) => n + d[field], 0).toLocaleString()} ${unit}` : `${series[hover].day}: ${series[hover][field].toLocaleString()} ${unit}`}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H + 18}`} width="100%" role="img" aria-label={`${label} per day`} onMouseLeave={() => setHover(null)}>
        {ticks.map(t => {
          const y = H - (t / max) * (H - 8);
          return <g key={t}><line x1={pad} x2={W} y1={y} y2={y} stroke="var(--border, #e5e2de)" strokeWidth={1} />
            <text x={pad - 4} y={y + 3} textAnchor="end" fontSize={9} fill="var(--muted, #77716b)">{t}</text></g>;
        })}
        {series.map((d, n) => {
          const h = d[field] ? Math.max(2, (d[field] / max) * (H - 8)) : 0;
          const x = pad + n * bw + 1, w = Math.max(1, bw - 2);
          return (
            <g key={d.day} onMouseEnter={() => setHover(n)}>
              <rect x={pad + n * bw} y={0} width={bw} height={H} fill="transparent" />
              {h > 0 && <path d={`M${x},${H} v${-(h - Math.min(4, w / 2))} q0,${-Math.min(4, w / 2)} ${Math.min(4, w / 2)},${-Math.min(4, w / 2)} h${w - 2 * Math.min(4, w / 2)} q${Math.min(4, w / 2)},0 ${Math.min(4, w / 2)},${Math.min(4, w / 2)} v${h - Math.min(4, w / 2)} z`}
                fill="var(--accent, #3b6fd8)" opacity={hover === null || hover === n ? 1 : 0.45} />}
            </g>
          );
        })}
        {[0, Math.floor(series.length / 2), series.length - 1].filter((v, i, a) => series[v] && a.indexOf(v) === i).map(n => (
          <text key={n} x={pad + n * bw + bw / 2} y={H + 14} textAnchor="middle" fontSize={9} fill="var(--muted, #77716b)">{series[n].day.slice(5)}</text>
        ))}
      </svg>
    </div>
  );
}

export function Usage({api, projectName}: {api: Api; projectName?: string}) {
  const [range, setRange] = useState('30d');
  const [view, setView] = useState<keyof typeof VIEWS>('execution');
  const [scope, setScope] = useState<'project' | 'all'>('project');
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  const [table, setTable] = useState(false);
  useEffect(() => {
    const to = new Date(), from = new Date(to.getTime() - (RANGES[range] - 1) * 86_400_000);
    const q = new URLSearchParams({from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10), ...(scope === 'project' && projectName ? {project: projectName} : {})});
    api('/usage?' + q).then(setData).catch(e => setError(e.message));
  }, [range, scope, projectName]);
  const t = data?.totals;
  const cols = view === 'execution' ? ['day', 'sessions', 'web', 'android', 'failed', 'steps', 'minutes'] : ['day', 'modelCalls', 'inputTokens', 'outputTokens', 'usd'];
  const tiles = view === 'execution'
    ? [['Sessions', t?.sessions], ['Test steps', t?.steps], ['Run minutes', t?.minutes], ['Sessions with findings', t?.failed]]
    : [['Model calls', t?.modelCalls], ['Input tokens', t?.inputTokens], ['Output tokens', t?.outputTokens], ['Spend', t ? `$${t.usd.toFixed(2)}` : undefined]];

  return (
    <div className="flex flex-col gap-4">
      <h1 className="m-0 text-xl font-semibold">Usage</h1>
      <div className="seg" role="tablist" style={{alignSelf: 'flex-start'}}>
        {Object.entries(VIEWS).map(([k, v]) => <button key={k} type="button" role="tab" aria-selected={view === k} className={view === k ? 'active' : ''} onClick={() => setView(k as any)}>{v}</button>)}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="filter-chip">Date
          <select aria-label="Date range" value={range} onChange={e => setRange(e.target.value)}>
            <option value="7d">Last 7 days</option><option value="30d">Last 30 days</option><option value="90d">Last 90 days</option>
          </select>
        </label>
        <label className="filter-chip">Scope
          <select aria-label="Scope" value={scope} onChange={e => setScope(e.target.value as any)}>
            <option value="project">{projectName ? `Project ${projectName}` : 'This project'}</option><option value="all">All projects</option>
          </select>
        </label>
        {data && <span className="muted text-sm">{data.from} → {data.to} (UTC days){data.budget.freeOnly ? ' · free models only' : ''}</span>}
        <button type="button" className="btn btn-secondary btn-sm ml-auto" onClick={() => setTable(v => !v)}>{table ? 'Show charts' : 'Show table'}</button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={!data} onClick={() => download(`testingagent-usage-${view}-${data.from}-${data.to}.csv`, csv(data.series, cols))}>
          <Download size={14} /> Download CSV
        </button>
      </div>
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {tiles.map(([label, v]) => (
          <div key={String(label)} className="card" style={{padding: 16}}>
            <div className="muted text-xs uppercase tracking-wide">{label}</div>
            <div className="text-2xl font-semibold tnum">{v === undefined ? '—' : typeof v === 'number' ? v.toLocaleString() : v}</div>
          </div>
        ))}
      </div>
      {data && (table ? (
        <div className="card" style={{padding: 0, overflowX: 'auto'}}>
          <table className="data-table">
            <thead><tr>{cols.map(c => <th key={c}>{c}</th>)}</tr></thead>
            <tbody>{[...data.series].reverse().map((r: any) => <tr key={r.day}>{cols.map(c => <td key={c} className="tnum">{r[c]}</td>)}</tr>)}</tbody>
          </table>
        </div>
      ) : view === 'execution' ? (
        <div className="grid gap-3 lg:grid-cols-2">
          <Bars series={data.series} field="steps" label="Test steps over time" unit="steps" />
          <Bars series={data.series} field="sessions" label="Sessions over time" unit="sessions" />
        </div>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          <Bars series={data.series} field="modelCalls" label="Model calls over time" unit="calls" />
          <Bars series={data.series} field="outputTokens" label="Output tokens over time" unit="tokens" />
        </div>
      ))}
    </div>
  );
}

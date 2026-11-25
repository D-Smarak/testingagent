import React, {useEffect, useState} from 'react';
import {api} from './api.ts';
import {useLiveEvents} from './live.ts';
import {Badge, Evidence} from './components.tsx';
import {Kanban} from './views/Kanban.tsx';
import {BrdTraceability} from './views/BrdTraceability.tsx';
import {Analytics} from './views/Analytics.tsx';
import {ReplayInspector} from './views/ReplayInspector.tsx';
import {Runs} from './views/Runs.tsx';
import {Incidents} from './views/Incidents.tsx';
import {Dossier} from './views/Dossier.tsx';
import {Matrix} from './views/Matrix.tsx';
import {Coverage} from './views/Coverage.tsx';
import {Schedules} from './views/Schedules.tsx';
import {Devices} from './views/Devices.tsx';
import {Projects} from './views/Projects.tsx';
import {Settings} from './views/Settings.tsx';
import {Integrations} from './views/Integrations.tsx';

const TABS = [
  'Kanban',
  'BRD',
  'Coverage',
  'Analytics',
  'Replays',
  'Runs',
  'Incidents',
  'Dossier',
  'Matrix',
  'Schedules',
  'Devices',
  'Projects',
  'Integrations',
  'Settings',
] as const;
type Tab = (typeof TABS)[number];

export function App() {
  const [data, setData] = useState<any>(null), [error, setError] = useState(''), [token, setToken] = useState('');
  const [tab, setTab] = useState<Tab>(() => (TABS as readonly string[]).includes(location.hash.slice(1)) ? (location.hash.slice(1) as Tab) : 'Runs');
  const [detail, setDetail] = useState<any>(null), [busy, setBusy] = useState(false);
  const [replayJobId, setReplayJobId] = useState<string | null>(null);
  const refresh = () => api('/overview').then(d => {
    setData(d);
    setError('');
  }).catch(e => setError(e.message));
  useEffect(() => {
    refresh();
  }, []);
  // M9: SSE push replaces the 10 s full /overview poll (30 s fallback reconcile inside the hook).
  const live = useLiveEvents(!!data, refresh);
  useEffect(() => {
    if (!data) return;
    const q = new URLSearchParams(location.search);
    const run = q.get('run'), incident = q.get('incident');
    const id = run || incident;
    if (id && /^[a-f0-9-]{36}$/.test(id)) api((run ? '/jobs/' : '/incidents/') + id).then(setDetail).catch(e => setError(e.message));
  }, [!!data]);
  async function action(fn: () => Promise<any>, opts?: {rethrow?: boolean}) {
    setBusy(true);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(String((e as Error).message ?? e));
      if (opts?.rethrow) throw e;
    } finally {
      setBusy(false);
    }
  }
  const open = (id: string) => void action(async () => setDetail(await api('/jobs/' + id).catch(() => api('/incidents/' + id))));
  const openIncident = (id: string) => void action(async () => setDetail(await api('/incidents/' + id)));
  const go = (t: Tab) => {
    setTab(t);
    setDetail(null);
    history.replaceState(null, '', '#' + t);
  };
  const openReplay = (jobId: string) => {
    setReplayJobId(jobId);
    setDetail(null);
    setTab('Replays');
    history.replaceState(null, '', '#Replays');
  };
  if (!data)
    return (
      <main className="login">
        <h1>TestingAgent</h1>
        <p>Internal testing, evidence, diagnosis and verified repair.</p>
        <form onSubmit={e => {
          e.preventDefault();
          void action(() => api('/session', {token}));
        }}>
          <label>Local administrator token<input type="password" value={token} onChange={e => setToken(e.target.value)} autoComplete="off" /></label>
          <button disabled={busy}>Sign in</button>
        </form>
        <p>Retrieve your token locally with <code>testingagent auth</code>.</p>
        {error && <p role="alert">{error}</p>}
      </main>
    );
  return (
    <>
      <header>
        <div><strong>TestingAgent</strong><span>Phase A · local QA control center</span></div>
        <div className={'live-indicator ' + (live.connected ? 'on' : 'off')} title={live.lastEventAt ? 'Last event ' + new Date(live.lastEventAt).toLocaleTimeString() : 'Waiting for events'}>
          {live.connected ? '● Live' : '○ Reconnecting'}
        </div>
        <div className="spend">{data.budget.freeOnly && <strong>Free models only · </strong>}${Number(data.actualUsd ?? data.spendUsd).toFixed(4)} used</div>
      </header>
      <nav aria-label="Main navigation">{TABS.map(t => <button key={t} className={tab === t ? 'active' : ''} onClick={() => go(t)}>{t}</button>)}</nav>
      <main>
        {error && <p role="alert" className="error">{error}</p>}
        {detail ? (
          <section>
            <div className="detail-actions">
              <button onClick={() => setDetail(null)}>← Back</button>
              {(detail.engine === 'mobile-explore' || detail.engine === 'mobile-flow') && detail.id && (
                <button className="btn-primary" onClick={() => openReplay(detail.id)}>Inspect Step Replay →</button>
              )}
            </div>
            <h2>{detail.title || 'Run ' + detail.id}</h2>
            <p><Badge value={detail.status} /> {detail.engine ? '· ' + detail.engine : ''}</p>
            {detail.result && <p>{detail.result.summary}</p>}
            <Evidence artifacts={detail.artifacts} />
            <details><summary>Execution details</summary><pre>{JSON.stringify(detail, null, 2)}</pre></details>
          </section>
        ) : (
          <>
            {tab === 'Kanban' && <Kanban data={data} api={api} action={action} openIncident={openIncident} />}
            {tab === 'BRD' && <BrdTraceability data={data} api={api} action={action} openIncident={openIncident} />}
            {tab === 'Coverage' && <Coverage data={data} api={api} action={action} open={open} />}
            {tab === 'Analytics' && <Analytics data={data} api={api} open={open} />}
            {tab === 'Replays' && <ReplayInspector data={data} api={api} open={open} initialJobId={replayJobId} />}
            {tab === 'Runs' && <Runs data={data} open={open} openReplay={openReplay} action={action} api={api} />}
            {tab === 'Incidents' && <Incidents data={data} open={openIncident} action={action} api={api} />}
            {tab === 'Dossier' && <Dossier data={data} api={api} />}
            {tab === 'Matrix' && <Matrix data={data} api={api} open={open} />}
            {tab === 'Schedules' && <Schedules api={api} action={action} />}
            {tab === 'Devices' && <Devices data={data} action={action} api={api} />}
            {tab === 'Projects' && <Projects data={data} action={action} api={api} busy={busy} />}
            {tab === 'Integrations' && <Integrations data={data} />}
            {tab === 'Settings' && <Settings data={data} action={action} api={api} show={setDetail} />}
          </>
        )}
      </main>
      <footer>Evidence-backed results · local only · no external production deployment</footer>
    </>
  );
}

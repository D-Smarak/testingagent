import React, {useEffect, useState} from 'react';
import {api} from './api.ts';
import {Badge, Evidence} from './components.tsx';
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

const TABS = ['Runs', 'Incidents', 'Dossier', 'Matrix', 'Coverage', 'Schedules', 'Devices', 'Projects', 'Integrations', 'Settings'] as const;
type Tab = (typeof TABS)[number];

export function App() {
  const [data, setData] = useState<any>(null), [error, setError] = useState(''), [token, setToken] = useState('');
  const [tab, setTab] = useState<Tab>(() => (TABS as readonly string[]).includes(location.hash.slice(1)) ? (location.hash.slice(1) as Tab) : 'Runs');
  const [detail, setDetail] = useState<any>(null), [busy, setBusy] = useState(false);
  const refresh = () => api('/overview').then(d => {
    setData(d);
    setError('');
  }).catch(e => setError(e.message));
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 10000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!data) return;
    const q = new URLSearchParams(location.search);
    const run = q.get('run'), incident = q.get('incident');
    const id = run || incident;
    if (id && /^[a-f0-9-]{36}$/.test(id)) api((run ? '/jobs/' : '/incidents/') + id).then(setDetail).catch(e => setError(e.message));
  }, [!!data]);
  async function action(fn: () => Promise<any>) {
    setBusy(true);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  }
  const open = (id: string) => action(async () => setDetail(await api('/jobs/' + id).catch(() => api('/incidents/' + id))));
  const openIncident = (id: string) => action(async () => setDetail(await api('/incidents/' + id)));
  const go = (t: Tab) => {
    setTab(t);
    setDetail(null);
    history.replaceState(null, '', '#' + t);
  };
  if (!data)
    return (
      <main className="login">
        <h1>TestingAgent</h1>
        <p>Internal testing, evidence, diagnosis and verified repair.</p>
        <form onSubmit={e => {
          e.preventDefault();
          action(() => api('/session', {token})).then(refresh);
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
        <div><strong>TestingAgent</strong><span>Phase A · local control plane</span></div>
        <div className="spend">{data.budget.freeOnly && <strong>Free models only · </strong>}${Number(data.actualUsd ?? data.spendUsd).toFixed(4)} used</div>
      </header>
      <nav>{TABS.map(t => <button key={t} className={tab === t ? 'active' : ''} onClick={() => go(t)}>{t}</button>)}</nav>
      <main>
        {error && <p role="alert" className="error">{error}</p>}
        {detail ? (
          <section>
            <button onClick={() => setDetail(null)}>← Back</button>
            <h2>{detail.title || 'Run ' + detail.id}</h2>
            <p><Badge value={detail.status} /> {detail.engine ? '· ' + detail.engine : ''}</p>
            {detail.result && <p>{detail.result.summary}</p>}
            <Evidence artifacts={detail.artifacts} />
            <details><summary>Execution details</summary><pre>{JSON.stringify(detail, null, 2)}</pre></details>
          </section>
        ) : (
          <>
            {tab === 'Runs' && <Runs data={data} open={open} action={action} api={api} />}
            {tab === 'Incidents' && <Incidents data={data} open={openIncident} action={action} api={api} />}
            {tab === 'Dossier' && <Dossier data={data} api={api} />}
            {tab === 'Matrix' && <Matrix data={data} api={api} open={open} />}
            {tab === 'Coverage' && <Coverage data={data} api={api} />}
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

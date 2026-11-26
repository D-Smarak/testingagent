import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {api, humanEngine, v2Projects} from './api.ts';
import {useLiveEvents} from './live.ts';
import {Badge, Modal, Severity} from './components.tsx';
import {
  IconBarChart,
  IconBoard,
  IconBug,
  IconCheckSquare,
  IconClock,
  IconFilm,
  IconFolder,
  IconHome,
  IconLayers,
  IconMenu,
  IconMoon,
  IconPhone,
  IconPlug,
  IconSearch,
  IconShield,
  IconSliders,
  IconSparkles,
  IconSun,
  IconTerminal,
} from './icons.tsx';
import {Overview} from './views/Overview.tsx';
import {ReplayInspector} from './views/ReplayInspector.tsx';
import {Kanban} from './views/Kanban.tsx';
import {Incidents} from './views/Incidents.tsx';
import {Dossier} from './views/Dossier.tsx';
import {BrdTraceability} from './views/BrdTraceability.tsx';
import {Runs} from './views/Runs.tsx';
import {Coverage} from './views/Coverage.tsx';
import {Matrix} from './views/Matrix.tsx';
import {Analytics} from './views/Analytics.tsx';
import {Devices} from './views/Devices.tsx';
import {Schedules} from './views/Schedules.tsx';
import {Projects} from './views/Projects.tsx';
import {Integrations} from './views/Integrations.tsx';
import {Experiments} from './views/Experiments.tsx';
import {Settings} from './views/Settings.tsx';
import {DetailDrawer} from './views/DetailDrawer.tsx';

export type TabId =
  | 'Overview'
  | 'Replays'
  | 'Kanban'
  | 'Incidents'
  | 'Dossier'
  | 'BRD'
  | 'Runs'
  | 'Coverage'
  | 'Matrix'
  | 'Analytics'
  | 'Experiments'
  | 'Devices'
  | 'Schedules'
  | 'Projects'
  | 'Integrations'
  | 'Settings';

const VALID_TABS: readonly TabId[] = [
  'Overview', 'Replays', 'Kanban', 'Incidents', 'Dossier', 'BRD',
  'Runs', 'Coverage', 'Matrix', 'Analytics', 'Experiments',
  'Devices', 'Schedules', 'Projects', 'Integrations', 'Settings',
];

type NavEntry = {
  id: TabId;
  label: string;
  icon: React.ReactNode;
  badge?: number;
  badgeTone?: 'warn' | 'bad';
};

function initialTabFromHash(): TabId {
  const hash = location.hash.replace(/^#/, '');
  return (VALID_TABS as readonly string[]).includes(hash) ? (hash as TabId) : 'Overview';
}

export function App() {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);

  const [tab, setTab] = useState<TabId>(initialTabFromHash);
  const [incidentsSubTab, setIncidentsSubTab] = useState<'list' | 'dossier' | 'export'>('list');
  const [coverageSubTab, setCoverageSubTab] = useState<'ledger' | 'matrix'>('ledger');
  const [selectedProject, setSelectedProject] = useState<string>(() => {
    try {
      return localStorage.getItem('ta_project') || '';
    } catch {
      return '';
    }
  });

  const [drawer, setDrawer] = useState<{kind: 'job' | 'incident'; data: any} | null>(null);
  const [replayJobId, setReplayJobId] = useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');

  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem('ta_theme');
      if (saved === 'dark' || saved === 'light') return saved;
    } catch {
      // ignore
    }
    return 'light';
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('ta_theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const refresh = useCallback(
    () =>
      api('/overview')
        .then(d => {
          setData(d);
          setError('');
        })
        .catch(e => setError(e.message)),
    [],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const live = useLiveEvents(Boolean(data), refresh);

  // Pick default v2 project once overview arrives
  const projects = useMemo(() => v2Projects(data?.projects ?? []), [data?.projects]);
  const activeProject = useMemo(() => {
    if (selectedProject && (data?.projects ?? []).some((p: any) => p.name === selectedProject)) return selectedProject;
    return projects[0]?.name || data?.projects?.[0]?.name || '';
  }, [selectedProject, projects, data?.projects]);

  useEffect(() => {
    if (activeProject) {
      try {
        localStorage.setItem('ta_project', activeProject);
      } catch {
        // ignore
      }
    }
  }, [activeProject]);

  // Support deep links `/?run=<uuid>` and `/?incident=<uuid>`
  useEffect(() => {
    if (!data) return;
    const q = new URLSearchParams(location.search);
    const run = q.get('run');
    const incident = q.get('incident');
    if (run && /^[a-f0-9-]{36}$/.test(run)) {
      api('/jobs/' + run)
        .then(res => setDrawer({kind: 'job', data: res}))
        .catch(e => setError(e.message));
    } else if (incident && /^[a-f0-9-]{36}$/.test(incident)) {
      api('/incidents/' + incident)
        .then(res => setDrawer({kind: 'incident', data: res}))
        .catch(e => setError(e.message));
    }
  }, [Boolean(data)]);

  // Cmd+K / Ctrl+K quick jump palette
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen(v => !v);
        setCmdQuery('');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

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

  const openRun = (id: string) => {
    void action(async () => {
      try {
        const res = await api('/jobs/' + id);
        setDrawer({kind: 'job', data: res});
      } catch {
        const inc = await api('/incidents/' + id);
        setDrawer({kind: 'incident', data: inc});
      }
    });
  };

  const openIncident = (id: string) => {
    void action(async () => {
      const res = await api('/incidents/' + id);
      setDrawer({kind: 'incident', data: res});
    });
  };

  const go = (next: string) => {
    const target = (VALID_TABS as readonly string[]).includes(next) ? (next as TabId) : 'Overview';
    if (target === 'Dossier') {
      setTab('Dossier');
    } else if (target === 'Matrix') {
      setTab('Matrix');
    } else {
      setTab(target);
      if (target === 'Incidents') setIncidentsSubTab('list');
      if (target === 'Coverage') setCoverageSubTab('ledger');
    }
    setMobileNavOpen(false);
    setCmdOpen(false);
    history.replaceState(null, '', '#' + target);
  };

  const openAgentExport = () => {
    setTab('Incidents');
    setIncidentsSubTab('export');
    setMobileNavOpen(false);
    setCmdOpen(false);
    history.replaceState(null, '', '#Incidents');
  };

  const openReplay = (jobId: string) => {
    setReplayJobId(jobId);
    setDrawer(null);
    setTab('Replays');
    setMobileNavOpen(false);
    history.replaceState(null, '', '#Replays');
  };

  // Sign-in screen (preserves exact accessible label & button text for automated checks)
  if (!data) {
    return (
      <main className="login-shell">
        <div className="login-card">
          <div className="brand-mark">
            <span className="brand-dot">TA</span>
            <div>
              <div>TestingAgent</div>
              <div className="small-copy muted" style={{fontWeight: 400}}>Local QA &amp; Verification Studio</div>
            </div>
          </div>
          <p className="small-copy">
            Sign in with your local administrator token to inspect test replays, triage issues, and export bug briefs for coding agents.
          </p>
          <form
            className="stack"
            onSubmit={e => {
              e.preventDefault();
              void action(() => api('/session', {token}));
            }}
          >
            <label className="field">
              Local administrator token
              <input
                type="password"
                value={token}
                onChange={e => setToken(e.target.value)}
                autoComplete="off"
                placeholder="Paste token from testingagent auth"
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              Sign in
            </button>
          </form>
          <p className="small-copy muted">
            Retrieve your token locally with <code>testingagent auth</code>.
          </p>
          {error && <div className="alert alert-error small-copy" role="alert">{error}</div>}
        </div>
      </main>
    );
  }

  const activeProjectRow = (data.projects ?? []).find((p: any) => p.name === activeProject);
  const projectIncidents = (data.incidents ?? []).filter((i: any) => !activeProjectRow || i.project_id === activeProjectRow.id);
  const openIssuesCount = projectIncidents.filter((i: any) => !['resolved', 'dismissed'].includes(i.status)).length;
  const activeRunsCount = (data.jobs ?? []).filter((j: any) => j.status === 'running' || j.status === 'queued').length;

  const navGroups: {label: string; items: NavEntry[]}[] = [
    {
      label: 'QA Studio',
      items: [
        {id: 'Overview', label: 'Overview', icon: <IconHome size={16} />},
        {id: 'Replays', label: 'Replays', icon: <IconFilm size={16} />},
        {id: 'Kanban', label: 'Board', icon: <IconBoard size={16} />},
        {id: 'Incidents', label: 'Incidents', icon: <IconBug size={16} />, badge: openIssuesCount || undefined, badgeTone: openIssuesCount > 0 ? 'bad' : undefined},
        {id: 'Dossier', label: 'Dossier', icon: <IconSparkles size={16} />},
        {id: 'BRD', label: 'Rules', icon: <IconCheckSquare size={16} />},
      ],
    },
    {
      label: 'Testing',
      items: [
        {id: 'Runs', label: 'Runs', icon: <IconTerminal size={16} />, badge: activeRunsCount || undefined, badgeTone: 'warn'},
        {id: 'Coverage', label: 'Coverage', icon: <IconLayers size={16} />},
        {id: 'Matrix', label: 'Matrix', icon: <IconShield size={16} />},
        {id: 'Analytics', label: 'Insights', icon: <IconBarChart size={16} />},
        {id: 'Experiments', label: 'Benchmarks & Experiments', icon: <IconSparkles size={16} />},
      ],
    },
    {
      label: 'System',
      items: [
        {id: 'Devices', label: 'Devices', icon: <IconPhone size={16} />},
        {id: 'Schedules', label: 'Schedules', icon: <IconClock size={16} />},
        {id: 'Projects', label: 'Projects', icon: <IconFolder size={16} />},
        {id: 'Integrations', label: 'Integrations', icon: <IconPlug size={16} />},
        {id: 'Settings', label: 'Settings', icon: <IconSliders size={16} />},
      ],
    },
  ];

  // Cmd+K quick search items
  const qLower = cmdQuery.trim().toLowerCase();
  const cmdNav = navGroups.flatMap(g => g.items).filter(i => !qLower || i.label.toLowerCase().includes(qLower) || i.id.toLowerCase().includes(qLower));
  const cmdIncidents = qLower
    ? projectIncidents
        .filter((i: any) => String(i.title ?? '').toLowerCase().includes(qLower) || String(i.location ?? '').toLowerCase().includes(qLower))
        .slice(0, 6)
    : [];
  const cmdRuns = qLower
    ? (data.jobs ?? [])
        .filter((j: any) => String(j.id).includes(qLower) || String(j.engine).includes(qLower) || String(j.result?.summary ?? '').toLowerCase().includes(qLower))
        .slice(0, 5)
    : [];

  return (
    <div className="app-shell">
      {mobileNavOpen && <div className="sidebar-backdrop" onClick={() => setMobileNavOpen(false)} />}

      <aside className={`sidebar ${mobileNavOpen ? 'mobile-open' : ''}`} aria-label="Main navigation">
        <div className="sidebar-brand">
          <div className="brand-mark">
            <span className="brand-dot">TA</span>
            <span>TestingAgent</span>
          </div>
          <span className="chip" style={{fontSize: 10.5}}>Local</span>
        </div>

        <nav className="sidebar-nav">
          {navGroups.map(group => (
            <div key={group.label} className="sidebar-group">
              <div className="sidebar-group-label">{group.label}</div>
              {group.items.map(item => (
                <button
                  key={item.id}
                  type="button"
                  className={`nav-item ${tab === item.id ? 'active' : ''}`}
                  onClick={() => go(item.id)}
                >
                  {item.icon}
                  <span>{item.label}</span>
                  {item.badge != null && (
                    <span className={`nav-badge ${item.badgeTone ?? ''}`}>{item.badge}</span>
                  )}
                </button>
              ))}
            </div>
          ))}
        </nav>

        <div className="sidebar-foot">
          <div className="row-between">
            <span>{data.budget?.freeOnly ? 'Free models only' : 'Paid routing'}</span>
            <strong className="tabular">${Number(data.actualUsd ?? data.spendUsd ?? 0).toFixed(4)}</strong>
          </div>
          <span>Loopback only · prod disabled</span>
        </div>
      </aside>

      <div className="main-col">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="btn btn-ghost btn-icon mobile-nav-btn"
              aria-label="Open menu"
              onClick={() => setMobileNavOpen(v => !v)}
            >
              <IconMenu size={18} />
            </button>

            <div className="project-picker">
              <span className="small-copy muted hide-sm">Project</span>
              <select
                aria-label="Active project"
                value={activeProject}
                onChange={e => setSelectedProject(e.target.value)}
              >
                {projects.map((p: any) => (
                  <option key={p.id} value={p.name}>{p.name}</option>
                ))}
                {(data.projects ?? [])
                  .filter((p: any) => p.config?.schemaVersion !== 2)
                  .map((p: any) => (
                    <option key={p.id} value={p.name}>{p.name} (legacy)</option>
                  ))}
              </select>
            </div>

            <div
              className={`live-pill ${live.connected ? 'on' : 'off'}`}
              title={live.lastEventAt ? 'Last event ' + new Date(live.lastEventAt).toLocaleTimeString() : 'Live event stream'}
            >
              <span className="live-dot" />
              <span>{live.connected ? 'Live' : 'Reconnecting'}</span>
            </div>
          </div>

          <div className="topbar-right">
            <button type="button" className="btn btn-secondary btn-sm hide-sm" onClick={() => { setCmdOpen(true); setCmdQuery(''); }}>
              <IconSearch size={14} />
              <span>Jump</span>
              <span className="kbd-hint">⌘K</span>
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={openAgentExport}>
              <IconSparkles size={14} />
              <span className="hide-sm">Export for Agent</span>
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
              onClick={() => setTheme(t => (t === 'dark' ? 'light' : 'dark'))}
            >
              {theme === 'dark' ? <IconSun size={16} /> : <IconMoon size={16} />}
            </button>
          </div>
        </header>

        <main className="content-area">
          {error && (
            <div className="alert alert-error" role="alert" style={{marginBottom: 14}}>
              <div style={{flex: 1}}>{error}</div>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setError('')}>Dismiss</button>
            </div>
          )}

          {tab === 'Overview' && (
            <Overview
              data={data}
              projectName={activeProject}
              live={live}
              api={api}
              action={action}
              onNavigate={go}
              openRun={openRun}
              openIncident={openIncident}
              openReplay={openReplay}
            />
          )}
          {tab === 'Replays' && (
            <ReplayInspector
              data={data}
              projectName={activeProject}
              api={api}
              openRun={openRun}
              openIncident={openIncident}
              initialJobId={replayJobId}
            />
          )}
          {tab === 'Kanban' && (
            <Kanban
              data={data}
              projectName={activeProject}
              api={api}
              action={action}
              openIncident={openIncident}
              openReplay={openReplay}
            />
          )}
          {tab === 'Incidents' && (
            <Incidents
              data={data}
              projectName={activeProject}
              openIncident={openIncident}
              openReplay={openReplay}
              action={action}
              api={api}
              initialTab={incidentsSubTab}
            />
          )}
          {tab === 'Dossier' && (
            <Dossier
              data={data}
              projectName={activeProject}
              api={api}
              openIncident={openIncident}
              openReplay={openReplay}
            />
          )}
          {tab === 'BRD' && (
            <BrdTraceability
              data={data}
              projectName={activeProject}
              api={api}
              action={action}
              openIncident={openIncident}
            />
          )}
          {tab === 'Runs' && (
            <Runs
              data={data}
              projectName={activeProject}
              live={live}
              openRun={openRun}
              openReplay={openReplay}
              action={action}
              api={api}
            />
          )}
          {tab === 'Coverage' && (
            <Coverage
              data={data}
              projectName={activeProject}
              api={api}
              action={action}
              openRun={openRun}
              initialTab={coverageSubTab}
            />
          )}
          {tab === 'Matrix' && (
            <Matrix
              data={data}
              projectName={activeProject}
              api={api}
              openRun={openRun}
            />
          )}
          {tab === 'Analytics' && (
            <Analytics
              data={data}
              projectName={activeProject}
              api={api}
              action={action}
              openRun={openRun}
              onNavigate={go}
            />
          )}
          {tab === 'Devices' && <Devices data={data} action={action} api={api} />}
          {tab === 'Schedules' && <Schedules api={api} action={action} lastEventAt={live.lastEventAt} />}
          {tab === 'Projects' && (
            <Projects
              data={data}
              projectName={activeProject}
              onSelectProject={setSelectedProject}
              action={action}
              api={api}
              busy={busy}
            />
          )}
          {tab === 'Integrations' && <Integrations data={data} projectName={activeProject} />}
          {tab === 'Experiments' && <Experiments api={api} projectName={activeProject} />}
          {tab === 'Settings' && <Settings data={data} action={action} api={api} />}
        </main>
      </div>

      {/* Global Slide-Over Detail Drawer (keeps scroll & page context intact!) */}
      {drawer && (
        <DetailDrawer
          detail={drawer.data}
          kind={drawer.kind}
          projectName={activeProject}
          api={api}
          action={action}
          onClose={() => setDrawer(null)}
          openRun={openRun}
          openIncident={openIncident}
          openReplay={openReplay}
        />
      )}

      {/* Quick Jump Command Palette (Cmd+K) */}
      <Modal
        open={cmdOpen}
        title="Quick Jump"
        subtitle="Jump to any page, issue, or recent run."
        onClose={() => setCmdOpen(false)}
        width={560}
      >
        <div className="search-wrap" style={{maxWidth: '100%'}}>
          <IconSearch size={15} />
          <input
            type="search"
            autoFocus
            placeholder="Search pages, bug titles, routes, or run IDs…"
            value={cmdQuery}
            onChange={e => setCmdQuery(e.target.value)}
          />
        </div>
        <div className="cmdk-list">
          {cmdNav.map(item => (
            <button key={item.id} type="button" className="cmdk-item" onClick={() => go(item.id)}>
              <span className="row-gap">{item.icon} <strong>{item.label}</strong></span>
              <span className="small-copy muted">Page</span>
            </button>
          ))}
          {cmdIncidents.map((inc: any) => (
            <button
              key={inc.id}
              type="button"
              className="cmdk-item"
              onClick={() => {
                setCmdOpen(false);
                openIncident(inc.id);
              }}
            >
              <span className="row-gap min-w-0">
                <Severity value={inc.severity} />
                <span className="truncate">{inc.title}</span>
              </span>
              <span className="small-copy muted">Issue</span>
            </button>
          ))}
          {cmdRuns.map((j: any) => (
            <button
              key={j.id}
              type="button"
              className="cmdk-item"
              onClick={() => {
                setCmdOpen(false);
                openRun(j.id);
              }}
            >
              <span className="row-gap min-w-0">
                <Badge value={j.status} />
                <span className="truncate">{humanEngine(j.engine, true)} · {j.id.slice(0, 8)}</span>
              </span>
              <span className="small-copy muted">Run</span>
            </button>
          ))}
        </div>
      </Modal>
    </div>
  );
}

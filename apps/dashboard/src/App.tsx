import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {api, humanEngine, v2Projects} from './api.ts';
import {connectionState, parseHash, routeHash, type Route} from './plain.ts';
import {Sheet, useTechMode} from './friendly.tsx';
import {Bugs, BugDetail} from './views/Bugs.tsx';
import {RunStory} from './views/RunStory.tsx';
import {Gallery} from './views/Gallery.tsx';
import {BugReport, RunReport} from './views/Report.tsx';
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
  IconPhone,
  IconPlug,
  IconSearch,
  IconShield,
  IconSliders,
  IconSparkles,
  IconTerminal,
  IconDownload,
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
import {Usage} from './views/Usage.tsx';
import {Projects} from './views/Projects.tsx';
import {Integrations} from './views/Integrations.tsx';
import {Experiments} from './views/Experiments.tsx';
import {NewSession} from './views/NewSession.tsx';
import {Findings} from './views/Findings.tsx';
import {Exports} from './views/Exports.tsx';
import {Sessions, describeSession} from './views/Sessions.tsx';
import {KnowledgePanel} from './views/Knowledge.tsx';
import {BookOpen, ChevronDown, ChevronRight, CircleDot, LayoutList, MessageSquare, Plus} from 'lucide-react';
import {Settings} from './views/Settings.tsx';
import {DetailDrawer} from './views/DetailDrawer.tsx';
import {OwnBugs} from './views/OwnBugs.tsx';
import {TestTypes} from './views/TestTypes.tsx';
import {Chat} from './views/Chat.tsx';

export type TabId =
  | 'Chat'
  | 'Bugs'
  | 'Gallery'
  | 'New'
  | 'Sessions'
  | 'Findings'
  | 'Exports'
  | 'Knowledge'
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
  | 'Usage'
  | 'Devices'
  | 'Schedules'
  | 'Projects'
  | 'Integrations'
  | 'OwnBugs'
  | 'TestTypes'
  | 'Settings';

const VALID_TABS: readonly TabId[] = [
  'Chat', 'Bugs', 'Gallery', 'New', 'Sessions', 'Findings', 'Exports', 'Knowledge', 'Overview', 'Replays', 'Kanban', 'Incidents', 'Dossier', 'BRD',
  'Runs', 'Coverage', 'Matrix', 'Analytics', 'Experiments', 'Usage',
  'Devices', 'Schedules', 'Projects', 'Integrations', 'OwnBugs', 'TestTypes', 'Settings',
];

type NavEntry = {
  id: TabId;
  label: string;
  icon: React.ReactNode;
  badge?: number;
  badgeTone?: 'warn' | 'bad';
};

/** Bugs is the calm default home; deep links (#bug/<id>, #run/<id>, #report/...) open detail pages. */
function initialTabFromHash(): TabId {
  const r = parseHash(location.hash, VALID_TABS, 'Bugs');
  return r.kind === 'tab' ? (r.tab as TabId) : 'Bugs';
}

export function App() {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);

  const [tab, setTab] = useState<TabId>(initialTabFromHash);
  const [detailRoute, setDetailRoute] = useState<Route | null>(() => {
    const r = parseHash(location.hash, VALID_TABS, 'Bugs');
    return r.kind === 'tab' ? null : r;
  });
  // The URL hash is the single source of truth for page + detail, so Back, Forward and shared links all work.
  useEffect(() => {
    const onHash = () => {
      const r = parseHash(location.hash, VALID_TABS, 'Bugs');
      if (r.kind === 'tab') { setDetailRoute(null); setTab(r.tab as TabId); } else setDetailRoute(r);
      setMobileNavOpen(false);
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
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
  const [moreOpen, setMoreOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('ta_more') === '1';
    } catch {
      return false;
    }
  });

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
  // Connection: quiet green dot when fine; a notice only if the link has been down for over 10 s.
  const [downSince, setDownSince] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (live.connected) { setDownSince(null); return; }
    setDownSince(d => d ?? Date.now());
    const t = setInterval(() => setNow(Date.now()), 2000);
    return () => clearInterval(t);
  }, [live.connected]);
  const conn = connectionState(live.connected, downSince, now);
  const [displayOpen, setDisplayOpen] = useState(false);
  const [techOn, setTechOn] = useTechMode();
  const mainRef = React.useRef<HTMLElement>(null);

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

  // Older table views: copy each header into its cells so rows can stack as labelled cards on phones (CSS only shows them there).
  useEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const label = () => el.querySelectorAll('table').forEach(t => {
      const heads = [...t.querySelectorAll('thead th')].map(h => (h.textContent ?? '').trim());
      if (!heads.length) return;
      t.querySelectorAll('tbody tr').forEach(r => [...r.children].forEach((c, i) => { if (heads[i] && c.getAttribute('data-label') !== heads[i]) c.setAttribute('data-label', heads[i]); }));
    });
    label();
    const mo = new MutationObserver(label);
    mo.observe(el, {childList: true, subtree: true});
    return () => mo.disconnect();
  }, [tab, Boolean(data)]);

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
    if (/^[a-f0-9-]{36}$/.test(id)) { location.hash = routeHash({kind: 'run', id}); return; }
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
    if (/^[a-f0-9-]{36}$/.test(id)) { location.hash = routeHash({kind: 'bug', id}); return; }
    void action(async () => {
      const res = await api('/incidents/' + id);
      setDrawer({kind: 'incident', data: res});
    });
  };

  const go = (next: string) => {
    const target = (VALID_TABS as readonly string[]).includes(next) ? (next as TabId) : 'Bugs';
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
    setDetailRoute(null);
    if (location.hash !== '#' + target) history.pushState(null, '', '#' + target);
  };

  const openAgentExport = () => {
    setDetailRoute(null);
    setTab('Incidents');
    setIncidentsSubTab('export');
    setMobileNavOpen(false);
    setCmdOpen(false);
    history.replaceState(null, '', '#Incidents');
  };

  const openReplay = (jobId: string) => {
    setReplayJobId(jobId);
    setDrawer(null);
    setDetailRoute(null);
    setTab('Replays');
    setMobileNavOpen(false);
    history.replaceState(null, '', '#Replays');
  };

  /** Run a finished test again as a brand-new run (old evidence stays), then follow it live on its run page. */
  const rerun = async (jobId: string) => {
    try {
      const r = await api(`/jobs/${jobId}/reproduce`, {});
      await refresh();
      if (r?.jobId) location.hash = routeHash({kind: 'run', id: r.jobId});
    } catch (e) {
      setError('Could not start the run again: ' + String((e as Error).message ?? e));
    }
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

  // Momentic-style primary navigation; everything else lives under "More" (collapsed by default).
  const primaryNav: NavEntry[] = [
    {id: 'Bugs', label: 'Bugs', icon: <IconBug size={16} />, badge: openIssuesCount || undefined, badgeTone: openIssuesCount > 0 ? 'bad' : undefined},
    {id: 'Sessions', label: 'Test runs', icon: <LayoutList size={16} />, badge: activeRunsCount || undefined, badgeTone: 'warn'},
    {id: 'Gallery', label: 'Screens', icon: <IconFilm size={16} />},
  ];
  const moreNav: NavEntry[] = [
    {id: 'Findings', label: 'Findings (table)', icon: <CircleDot size={16} />},
    {id: 'Exports', label: 'Export & share', icon: <IconDownload size={16} />},
    {id: 'Schedules', label: 'Schedules', icon: <IconClock size={16} />},
    {id: 'Knowledge', label: 'Knowledge', icon: <BookOpen size={16} />},
    {id: 'Overview', label: 'Overview', icon: <IconHome size={16} />},
    {id: 'Replays', label: 'Replays', icon: <IconFilm size={16} />},
    {id: 'Kanban', label: 'Board', icon: <IconBoard size={16} />},
    {id: 'BRD', label: 'Rules', icon: <IconCheckSquare size={16} />},
    {id: 'TestTypes', label: 'Test types', icon: <IconCheckSquare size={16} />},
    {id: 'Coverage', label: 'Coverage', icon: <IconLayers size={16} />},
    {id: 'Analytics', label: 'Insights', icon: <IconBarChart size={16} />},
    {id: 'Experiments', label: 'Benchmarks & Experiments', icon: <IconSparkles size={16} />},
    {id: 'Devices', label: 'Devices', icon: <IconPhone size={16} />},
    {id: 'Integrations', label: 'Integrations', icon: <IconPlug size={16} />},
    {id: 'Runs', label: 'Run launcher', icon: <IconTerminal size={16} />},
    {id: 'Incidents', label: 'Incident details', icon: <IconBug size={16} />},
    {id: 'Dossier', label: 'Dossier', icon: <IconSparkles size={16} />},
    {id: 'Matrix', label: 'Matrix', icon: <IconShield size={16} />},
    {id: 'Projects', label: 'Projects', icon: <IconFolder size={16} />},
    {id: 'OwnBugs', label: "TestingAgent's own bugs", icon: <IconBug size={16} />},
  ];
  const chatNav: NavEntry = {id: 'Chat', label: 'Chat', icon: <MessageSquare size={16} />};
  const navGroups: {label: string; items: NavEntry[]}[] = [
    {label: 'Main', items: [{id: 'New', label: 'New test', icon: <Plus size={16} />}, chatNav, ...primaryNav]},
    {label: 'More', items: moreNav},
    {label: 'Settings', items: [{id: 'Settings', label: 'Settings', icon: <IconSliders size={16} />}]},
  ];
  const recentSessions = (data.jobs ?? []).filter((j: any) => !activeProjectRow || j.project_id === activeProjectRow.id).slice(0, 6);
  const navButton = (item: NavEntry) => (
    <button key={item.id} type="button" className={`nav-item ${tab === item.id ? 'active' : ''}`} aria-current={tab === item.id ? 'page' : undefined} onClick={() => go(item.id)}>
      {item.icon}
      <span>{item.label}</span>
      {item.badge != null && <span className={`nav-badge ${item.badgeTone ?? ''}`}>{item.badge}</span>}
    </button>
  );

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
          <div className="project-picker" style={{width: '100%'}}>
            <span className="brand-dot">TA</span>
            <select aria-label="Active project" value={activeProject} onChange={e => setSelectedProject(e.target.value)} style={{flex: 1, fontWeight: 600}}>
              {projects.map((p: any) => <option key={p.id} value={p.name}>{p.name}</option>)}
            </select>
          </div>
        </div>

        <nav className="sidebar-nav">
          <div className="sidebar-group">
            <button type="button" className={`nav-item nav-primary ${tab === 'New' ? 'active' : ''}`} aria-current={tab === 'New' ? 'page' : undefined} onClick={() => go('New')}>
              <Plus size={16} /><span>New test</span>
            </button>
            {navButton(chatNav)}
            {primaryNav.map(navButton)}
          </div>

          {recentSessions.length > 0 && (
            <div className="sidebar-group">
              <div className="sidebar-group-label">Recent tests</div>
              {recentSessions.map((j: any) => (
                <button key={j.id} type="button" className="nav-item nav-recent" title={describeSession(j)} onClick={() => openRun(j.id)}>
                  <span className={`status-dot ${j.status}`} aria-hidden />
                  <span className="truncate">{describeSession(j)}</span>
                </button>
              ))}
            </div>
          )}

          <div className="sidebar-group">
            <button type="button" className="sidebar-group-label sidebar-toggle" aria-expanded={moreOpen} onClick={() => {
              setMoreOpen(v => {
                try {
                  localStorage.setItem('ta_more', v ? '0' : '1');
                } catch {
                  // ignore
                }
                return !v;
              });
            }}>
              {moreOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Advanced
            </button>
            {(moreOpen || moreNav.some(i => i.id === tab)) && moreNav.map(navButton)}
          </div>
        </nav>

        <div className="sidebar-foot">
          <div className="row-between" role="button" tabIndex={0} style={{cursor: 'pointer'}} onClick={() => go('Usage')} onKeyDown={e => { if (e.key === 'Enter') go('Usage'); }}>
            <span>Usage →</span>
            <strong className="tabular">{data.budget?.freeOnly ? 'Free models' : 'Paid'} · ${Number(data.actualUsd ?? data.spendUsd ?? 0).toFixed(2)}</strong>
          </div>
          <span>Local stack only · production off</span>
          <button type="button" className={`nav-item ${tab === 'Settings' ? 'active' : ''}`} onClick={() => go('Settings')}>
            <IconSliders size={16} /><span>Settings</span>
          </button>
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

            {conn === 'ok' && <span className="conn-dot" role="img" aria-label="Live updates on" title="Live updates on" />}
            {conn === 'down' && <div className="live-pill off" role="status"><span className="live-dot" /><span>Connection lost, retrying</span></div>}
          </div>

          <div className="topbar-right">
            <button type="button" className="btn btn-secondary btn-sm hide-sm" onClick={() => { setCmdOpen(true); setCmdQuery(''); }}>
              <IconSearch size={14} />
              <span>Jump</span>
              <span className="kbd-hint">⌘K</span>
            </button>
            <button type="button" className="btn btn-ghost btn-icon fr-gear" aria-label="Display settings" title="Display settings" onClick={() => setDisplayOpen(true)}>
              <IconSliders size={18} />
            </button>
          </div>
        </header>

        <main className={`content-area ${(detailRoute || tab === 'Bugs' || tab === 'Gallery') ? '' : 'fr-legacy'}`} ref={mainRef}>
          {error && (
            <div className="alert alert-error" role="alert" style={{marginBottom: 14}}>
              <div style={{flex: 1}}>{error}</div>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setError('')}>Dismiss</button>
            </div>
          )}

          {detailRoute?.kind === 'bug' && <BugDetail id={detailRoute.id} data={data} projectName={activeProject} onRerun={rerun} />}
          {detailRoute?.kind === 'run' && <RunStory id={detailRoute.id} data={data} projectName={activeProject} onRetry={rerun} onLaunch={() => go('New')} openReplay={openReplay} />}
          {detailRoute?.kind === 'report-bug' && <BugReport id={detailRoute.id} data={data} projectName={activeProject} />}
          {detailRoute?.kind === 'report-run' && <RunReport id={detailRoute.id} data={data} projectName={activeProject} />}
          {!detailRoute && tab === 'Bugs' && <Bugs data={data} projectName={activeProject} />}
          {!detailRoute && tab === 'Gallery' && <Gallery data={data} projectName={activeProject} />}
          {!detailRoute && tab === 'New' && (
            <NewSession data={data} projectName={activeProject} api={api}
              onStarted={ids => { void refresh(); if (ids.length) { go('Sessions'); openRun(ids[0]); } }} />
          )}
          {!detailRoute && tab === 'Sessions' && <Sessions data={data} projectName={activeProject} live={live} api={api} action={action} openRun={openRun} openReplay={openReplay} />}
          {!detailRoute && tab === 'Exports' && <Exports projectName={activeProject} />}
          {!detailRoute && tab === 'Findings' && <Findings data={data} projectName={activeProject} api={api} openIncident={openIncident} openExport={openAgentExport} />}
          {!detailRoute && tab === 'Knowledge' && (activeProject ? <KnowledgePanel project={activeProject} api={api}
            environments={(data.environments ?? []).filter((e: any) => e.project_id === activeProjectRow?.id && e.kind !== 'production').map((e: any) => e.name)} /> : null)}
          {!detailRoute && tab === 'Overview' && (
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
          {!detailRoute && tab === 'Replays' && (
            <ReplayInspector
              data={data}
              projectName={activeProject}
              api={api}
              openRun={openRun}
              openIncident={openIncident}
              initialJobId={replayJobId}
            />
          )}
          {!detailRoute && tab === 'Kanban' && (
            <Kanban
              data={data}
              projectName={activeProject}
              api={api}
              action={action}
              openIncident={openIncident}
              openReplay={openReplay}
            />
          )}
          {!detailRoute && tab === 'Incidents' && (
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
          {!detailRoute && tab === 'Dossier' && (
            <Dossier
              data={data}
              projectName={activeProject}
              api={api}
              openIncident={openIncident}
              openReplay={openReplay}
            />
          )}
          {!detailRoute && tab === 'BRD' && (
            <BrdTraceability
              data={data}
              projectName={activeProject}
              api={api}
              action={action}
              openIncident={openIncident}
            />
          )}
          {!detailRoute && tab === 'Runs' && (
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
          {!detailRoute && tab === 'Coverage' && (
            <Coverage
              data={data}
              projectName={activeProject}
              api={api}
              action={action}
              openRun={openRun}
              initialTab={coverageSubTab}
            />
          )}
          {!detailRoute && tab === 'Matrix' && (
            <Matrix
              data={data}
              projectName={activeProject}
              api={api}
              openRun={openRun}
            />
          )}
          {!detailRoute && tab === 'Analytics' && (
            <Analytics
              data={data}
              projectName={activeProject}
              api={api}
              action={action}
              openRun={openRun}
              onNavigate={go}
            />
          )}
          {!detailRoute && tab === 'Devices' && <Devices data={data} action={action} api={api} />}
          {!detailRoute && tab === 'Schedules' && <Schedules api={api} action={action} lastEventAt={live.lastEventAt} project={activeProject || undefined}
            environments={(data.environments ?? []).filter((e: any) => e.project_id === activeProjectRow?.id && e.kind !== 'production').map((e: any) => e.name)} />}
          {!detailRoute && tab === 'Projects' && (
            <Projects
              data={data}
              projectName={activeProject}
              onSelectProject={setSelectedProject}
              action={action}
              api={api}
              busy={busy}
            />
          )}
          {!detailRoute && tab === 'Integrations' && <Integrations data={data} projectName={activeProject} />}
          {!detailRoute && tab === 'Experiments' && <Experiments api={api} projectName={activeProject} />}
          {!detailRoute && tab === 'Usage' && <Usage api={api} projectName={activeProject} />}
          {!detailRoute && tab === 'Chat' && <Chat api={api} projectName={activeProject} targets={activeProjectRow?.config?.targets ?? []} environments={(activeProjectRow?.config?.environments ?? []).filter((e: any) => e.kind !== 'production').map((e: any) => e.name)} />}
          {!detailRoute && tab === 'TestTypes' && <TestTypes api={api} openRun={openRun} />}
          {!detailRoute && tab === 'OwnBugs' && <OwnBugs api={api} openRun={openRun} />}
          {!detailRoute && tab === 'Settings' && <Settings data={data} action={action} api={api} projectName={activeProject} />}
        </main>
        <nav className="fr-tabbar" aria-label="Quick navigation">
          {[['Bugs', 'Bugs', '🐞'], ['Sessions', 'Runs', '▶'], ['Gallery', 'Screens', '▦'], ['New', 'New test', '+']].map(([id, label, glyph]) => (
            <button key={id} type="button" className={!detailRoute && tab === id ? 'on' : ''} aria-current={!detailRoute && tab === id ? 'page' : undefined} onClick={() => go(id)}>
              <span aria-hidden>{glyph}</span><span>{label}</span>
            </button>
          ))}
          <button type="button" onClick={() => setMobileNavOpen(v => !v)} aria-label="More menu"><span aria-hidden>☰</span><span>More</span></button>
        </nav>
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

      <Sheet open={displayOpen} title="Display" onClose={() => setDisplayOpen(false)}>
        <label className="fr-switchrow"><span><b>Technical details</b><small>Show severity, evidence levels, signatures and run tools for QA engineers.</small></span>
          <input type="checkbox" role="switch" checked={techOn} onChange={e => setTechOn(e.target.checked)} /></label>
        <label className="fr-switchrow"><span><b>Dark theme</b><small>Easier on the eyes at night.</small></span>
          <input type="checkbox" role="switch" checked={theme === 'dark'} onChange={e => setTheme(e.target.checked ? 'dark' : 'light')} /></label>
      </Sheet>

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

import React, {useEffect, useMemo, useState} from 'react';
import {ago, connectedAndroidDevices, humanEngine, parseDeviceInfo, pickAndroidDevice, v2Projects} from '../api.ts';
import {Badge, EmptyState, Scroll} from '../components.tsx';
import {projectParts} from '../plain.ts';
import {
  IconAlert,
  IconBug,
  IconCheckSquare,
  IconCode,
  IconFilm,
  IconPhone,
  IconPlay,
  IconSearch,
  IconShield,
  IconSliders,
  IconSparkles,
  IconTerminal,
} from '../icons.tsx';

type PresetItem = {
  id: string;
  title: string;
  subtitle: string;
  kind: 'flutter' | 'web' | 'api' | 'model';
  device: boolean;
  icon: React.ReactNode;
};

const QUICK_PRESETS: readonly PresetItem[] = [
  {
    id: 'mobile-explore',
    title: 'Explore Mobile App',
    subtitle: 'Auto-picks your connected phone & latest APK build',
    kind: 'flutter',
    device: true,
    icon: <IconPhone size={18} />,
  },
  {
    id: 'web',
    title: 'Check Web Pages',
    subtitle: 'Tests desktop & mobile web views for errors & a11y',
    kind: 'web',
    device: false,
    icon: <IconCode size={18} />,
  },
  {
    id: 'api-coverage',
    title: 'Check All APIs',
    subtitle: 'Sweeps every live OpenAPI endpoint safely',
    kind: 'api',
    device: false,
    icon: <IconTerminal size={18} />,
  },
  {
    id: 'ux-review',
    title: 'Visual UX Audit',
    subtitle: 'Checks recent screenshots for broken or clipped UI',
    kind: 'model',
    device: false,
    icon: <IconSparkles size={18} />,
  },
  {
    id: 'mobile-flow',
    title: 'Run Mobile Flow',
    subtitle: 'Replays a scripted mobile journey on device',
    kind: 'flutter',
    device: true,
    icon: <IconPlay size={18} />,
  },
];

type MoreEngineItem = {
  id: string;
  kind: 'flutter' | 'web' | 'api' | 'websocket' | 'model' | 'source';
  device: boolean;
};

const MORE_ENGINES: readonly MoreEngineItem[] = [
  {id: 'flutter-build', kind: 'flutter', device: false},
  {id: 'flutter-test', kind: 'flutter', device: false},
  {id: 'android-profile', kind: 'flutter', device: true},
  {id: 'diagnose', kind: 'model', device: false},
  {id: 'investigate', kind: 'model', device: false},
  {id: 'api-contract', kind: 'api', device: false},
  {id: 'api-authz', kind: 'api', device: false},
  {id: 'api-fuzz', kind: 'api', device: false},
  {id: 'api-race', kind: 'api', device: false},
  {id: 'api-scenario', kind: 'api', device: false},
  {id: 'api-security', kind: 'api', device: false},
  {id: 'load', kind: 'api', device: false},
  {id: 'fault-injection', kind: 'api', device: false},
  {id: 'operations', kind: 'api', device: false},
  {id: 'web-compare', kind: 'web', device: false},
  {id: 'ws-auth', kind: 'websocket', device: false},
  {id: 'ws-scenario', kind: 'api', device: false},
  {id: 'static-analysis', kind: 'source', device: false},
  {id: 'code-tests', kind: 'source', device: false},
  {id: 'apk-audit', kind: 'flutter', device: false},
  {id: 'repo-secrets', kind: 'source', device: false},
  {id: 'image-scan', kind: 'source', device: false},
  {id: 'infra-security', kind: 'source', device: false},
];

const DEVICE_ENGINE_SET = new Set(['mobile-explore', 'mobile-flow', 'android-profile', 'maestro', 'artemis', 'install']);
const REPLAYABLE_ENGINES = new Set(['mobile-explore', 'mobile-flow', 'web', 'ux-review']);
const OBSERVE_ENGINE_SET = new Set([
  'web',
  'api-contract',
  'ws-auth',
  'infra-security',
  'repo-secrets',
  'image-scan',
  'flutter-test',
  'apk-audit',
  'static-analysis',
  'playwright',
]);

function engineCategory(engine?: string | null): 'Mobile' | 'Web' | 'API' | 'UX' | 'Analysis' {
  switch (engine) {
    case 'mobile-explore':
    case 'mobile-flow':
    case 'flutter-build':
    case 'flutter-test':
    case 'android-profile':
    case 'maestro':
    case 'artemis':
    case 'install':
    case 'apk-audit':
      return 'Mobile';
    case 'web':
    case 'web-compare':
    case 'playwright':
      return 'Web';
    case 'api-coverage':
    case 'api-contract':
    case 'api-authz':
    case 'api-fuzz':
    case 'api-race':
    case 'api-scenario':
    case 'api-security':
    case 'load':
    case 'fault-injection':
    case 'operations':
    case 'ws-auth':
    case 'ws-scenario':
      return 'API';
    case 'ux-review':
      return 'UX';
    default:
      return 'Analysis';
  }
}

function formatLiveStep(stepEvent: any): string {
  const payload = stepEvent?.data?.data ?? stepEvent?.data ?? stepEvent ?? {};
  const parts: string[] = [];
  if (typeof payload.index === 'number') parts.push(`Step #${payload.index + 1}`);
  if (payload.phase) parts.push(String(payload.phase));
  if (payload.route) parts.push(String(payload.route));
  if (payload.action) parts.push(String(payload.action));
  if (payload.note) parts.push(String(payload.note));
  if (payload.cacheHit) parts.push('cache hit');
  if (payload.healed) parts.push('auto-healed');
  return parts.length ? parts.join(' · ') : 'Running…';
}

export function Runs({
  data,
  projectName,
  live,
  openRun,
  open,
  openReplay,
  action,
  api,
}: {
  data: any;
  projectName?: string;
  live?: {connected: boolean; steps: Record<string, any[]>};
  openRun?: (id: string) => void;
  open?: (id: string) => void;
  openReplay?: (id: string) => void;
  action: (fn: () => Promise<any>, opts?: {rethrow?: boolean}) => Promise<void> | void;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
}) {
  const handleOpenRun = openRun ?? open ?? (() => {});
  const v2 = v2Projects(data.projects ?? []);
  const projectList: any[] = v2.length ? v2 : (data.projects ?? []);

  const [projectId, setProjectId] = useState<string>(() => {
    const byName = projectName ? projectList.find((p: any) => p.name === projectName) : null;
    return byName?.id ?? projectList[0]?.id ?? '';
  });

  useEffect(() => {
    if (projectName) {
      const matched = projectList.find((p: any) => p.name === projectName);
      if (matched?.id && matched.id !== projectId) setProjectId(matched.id);
    } else if (!projectId && projectList[0]?.id) {
      setProjectId(projectList[0].id);
    }
  }, [projectName, projectList, projectId]);

  const selectedProject = useMemo(
    () => (data.projects ?? []).find((p: any) => p.id === projectId) ?? projectList[0] ?? null,
    [data.projects, projectId, projectList],
  );

  const projectById = useMemo(() => {
    const map = new Map<string, any>();
    for (const p of data.projects ?? []) map.set(p.id, p);
    return map;
  }, [data.projects]);

  const [engine, setEngine] = useState<string>('mobile-explore');
  // Phone runs are offered only for a project with a mobile app.
  const hasMobileApp = projectParts(selectedProject).mobile;
  const presets = QUICK_PRESETS.filter(p => hasMobileApp || p.kind !== 'flutter');
  const moreEngines = MORE_ENGINES.filter(m => hasMobileApp || m.kind !== 'flutter');
  useEffect(() => {
    if (!hasMobileApp && [...QUICK_PRESETS, ...MORE_ENGINES].some(p => p.id === engine && p.kind === 'flutter')) setEngine('web');
  }, [hasMobileApp, engine]);
  const [environment, setEnvironment] = useState<string>('local');
  const [targetId, setTargetId] = useState<string>('');
  const [preferredDeviceId, setDeviceId] = useState<string>('');
  const [selectedBuildKey, setSelectedBuildKey] = useState<string>('');

  // Advanced engineering controls
  const [strategy, setStrategy] = useState<'rule' | 'fast-check' | 'ai'>('rule');
  const [persona, setPersona] = useState<'default' | 'first-time-user' | 'unicode-a11y' | 'impatient-buyer' | 'edge-input'>('default');
  const [displayOverride, setDisplayOverride] = useState<'persona' | 'off' | '1.3' | '2.0' | '2.0-dark' | 'dark'>('persona');
  const [systemOneMode, setSystemOneMode] = useState<'shadow' | 'off' | 'act'>('shadow');
  const [maxSteps, setMaxSteps] = useState<number>(40);
  const [maxMinutes, setMaxMinutes] = useState<number>(6);
  const [sweepAllRoutes, setSweepAllRoutes] = useState<boolean>(false);
  const [autoUxReview, setAutoUxReview] = useState<boolean>(false);
  const [adaptabilityPass, setAdaptabilityPass] = useState<boolean>(false);
  const [faultProfile, setFaultProfile] = useState<'none' | 'slow-3g' | 'http-500' | 'timeout'>('none');
  const [selectedMissionIds, setSelectedMissionIds] = useState<string[]>([]);
  const [pinnedSha256, setPinnedSha256] = useState<string>('');
  const [customBuildJobId, setCustomBuildJobId] = useState<string>('');
  const [flowPath, setFlowPath] = useState<string>('');
  const [question, setQuestion] = useState<string>('');
  const [profileOp, setProfileOp] = useState<'observe' | 'cold-start'>('observe');
  const [wsScenario, setWsScenario] = useState<string>('');

  const [launchNotice, setLaunchNotice] = useState<{id: string; engine: string} | null>(null);
  const [launchError, setLaunchError] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);

  // History filters
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'passed' | 'failed' | 'running' | 'blocked'>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | 'Mobile' | 'Web' | 'API' | 'UX' | 'Analysis'>('all');

  const projectEnvs = useMemo(() => {
    const envs = (data.environments ?? []).filter((e: any) => !selectedProject?.id || e.project_id === selectedProject.id);
    if (envs.length) return envs;
    const cfgEnvs = selectedProject?.config?.environments ?? [];
    if (cfgEnvs.length) return cfgEnvs;
    return [{id: 'local', name: 'local', kind: 'local'}];
  }, [data.environments, selectedProject]);

  useEffect(() => {
    const fallbackEnv =
      projectEnvs.find((e: any) => e.kind === 'local') ??
      projectEnvs.find((e: any) => e.kind !== 'production') ??
      projectEnvs[0];
    if (fallbackEnv && !projectEnvs.some((e: any) => e.name === environment && e.kind !== 'production')) {
      setEnvironment(fallbackEnv.name);
    }
  }, [projectEnvs, environment]);

  const engineMeta = useMemo(() => {
    const p = QUICK_PRESETS.find(x => x.id === engine);
    if (p) return {id: p.id, kind: p.kind, device: p.device};
    const m = MORE_ENGINES.find(x => x.id === engine);
    if (m) return m;
    return {id: engine, kind: 'model' as const, device: DEVICE_ENGINE_SET.has(engine)};
  }, [engine]);

  const needsDevice = DEVICE_ENGINE_SET.has(engine);
  const needsBuild = engine === 'mobile-explore' || engine === 'mobile-flow' || engine === 'apk-audit';

  const matchingTargets = useMemo(() => {
    const targets: any[] = selectedProject?.config?.targets ?? [];
    if (engine === 'ws-auth') {
      return targets.filter(
        (t: any) => (t.kind === 'websocket' || t.kind === 'api') && (!t.environment || t.environment === environment),
      );
    }
    if (engineMeta.kind === 'model' || engineMeta.kind === 'source') return [];
    return targets.filter(
      (t: any) => t.kind === engineMeta.kind && (!t.environment || t.environment === environment),
    );
  }, [selectedProject, engine, engineMeta.kind, environment]);

  useEffect(() => {
    if (matchingTargets.length && !matchingTargets.some(t => t.id === targetId)) {
      setTargetId(matchingTargets[0].id);
    } else if (!matchingTargets.length && targetId) {
      setTargetId('');
    }
  }, [matchingTargets, targetId]);

  const availableBuilds = useMemo(() => {
    const seen = new Map<string, {buildJobId: string; buildSha256: string; packageName?: string; mode?: string; label: string}>();
    for (const j of data.jobs ?? []) {
      if (selectedProject?.id && j.project_id !== selectedProject.id) continue;
      if (j.engine === 'flutter-build' && j.status === 'passed' && j.result?.details?.sha256) {
        const mode = String(j.result.details.mode ?? j.input?.mode ?? 'debug');
        const key = `${j.id}:${j.result.details.sha256}`;
        if (!seen.has(key)) {
          seen.set(key, {
            buildJobId: j.id,
            buildSha256: j.result.details.sha256,
            packageName: j.result.details.packageName,
            mode,
            label: `${j.id.slice(0, 8)} · ${j.result.details.flavor ?? 'dev'}/${mode} · ${ago(j.created_at)}`,
          });
        }
      } else if ((j.engine === 'mobile-explore' || j.engine === 'mobile-flow') && j.input?.buildJobId && j.input?.buildSha256) {
        const key = `${j.input.buildJobId}:${j.input.buildSha256}`;
        if (!seen.has(key)) {
          seen.set(key, {
            buildJobId: j.input.buildJobId,
            buildSha256: j.input.buildSha256,
            packageName: j.policy_snapshot?.packageName,
            mode: 'debug',
            label: `${String(j.input.buildJobId).slice(0, 8)} · verified in ${humanEngine(j.engine, true)} · ${ago(j.created_at)}`,
          });
        }
      }
    }
    const all = [...seen.values()];
    if (engine === 'mobile-explore') return all.filter(b => !b.mode || b.mode === 'debug');
    return all;
  }, [data.jobs, selectedProject?.id, engine]);

  useEffect(() => {
    if (availableBuilds.length && !availableBuilds.some(b => `${b.buildJobId}:${b.buildSha256}` === selectedBuildKey)) {
      setSelectedBuildKey(`${availableBuilds[0].buildJobId}:${availableBuilds[0].buildSha256}`);
    }
  }, [availableBuilds, selectedBuildKey]);

  const selectedBuild = useMemo(() => {
    if (customBuildJobId.trim()) {
      const hit = availableBuilds.find(b => b.buildJobId === customBuildJobId.trim());
      if (hit) return hit;
    }
    return availableBuilds.find(b => `${b.buildJobId}:${b.buildSha256}` === selectedBuildKey) ?? availableBuilds[0] ?? null;
  }, [availableBuilds, selectedBuildKey, customBuildJobId]);

  const availableMissions = useMemo(() => {
    const tgt = matchingTargets.find(t => t.id === targetId) ?? matchingTargets[0];
    return Array.isArray(tgt?.explorer?.missions) ? tgt.explorer.missions : [];
  }, [matchingTargets, targetId]);

  const wsScenarios = useMemo(() => {
    const tgt = matchingTargets.find(t => t.id === targetId) ?? matchingTargets[0];
    return Array.isArray(tgt?.websocketScenarios) ? tgt.websocketScenarios : [];
  }, [matchingTargets, targetId]);

  useEffect(() => {
    if (wsScenarios.length && !wsScenarios.some((s: any) => s.id === wsScenario)) {
      setWsScenario(wsScenarios[0].id);
    }
  }, [wsScenarios, wsScenario]);

  const investigations: any[] = Array.isArray(selectedProject?.config?.investigations)
    ? selectedProject.config.investigations
    : [];

  const toggleMission = (id: string) => {
    setSelectedMissionIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  const inferPackageName = () => {
    if (!needsDevice) return undefined;
    if (selectedBuild?.packageName) return selectedBuild.packageName;
    const tgt = matchingTargets.find(t => t.id === targetId) ?? matchingTargets[0];
    if (tgt?.flavors) {
      const devFlavor = tgt.flavors.dev ?? Object.values(tgt.flavors)[0];
      if ((devFlavor as any)?.packageName) return (devFlavor as any).packageName as string;
    }
    if (selectedProject?.config?.packageName) return selectedProject.config.packageName as string;
    return undefined;
  };
  const packageName = inferPackageName();
  const devices = connectedAndroidDevices(data.devices ?? []).filter(d =>
    packageName ? d.grants?.includes(packageName) : d.grants?.length);
  const selectedDeviceObj = pickAndroidDevice(devices, preferredDeviceId, engine === 'android-profile');
  const deviceId = selectedDeviceObj?.id ?? '';

  const launchRun = (e: React.FormEvent) => {
    e.preventDefault();
    setLaunchError('');
    setLaunchNotice(null);
    if (!selectedProject?.id) {
      setLaunchError('Select a project first.');
      return;
    }
    if (needsDevice && !deviceId) {
      setLaunchError('Connect an Android phone or TestingAgent emulator with a grant for this app.');
      return;
    }

    const input: Record<string, unknown> = {};
    let scenarioIdOverride: string | undefined;

    if (engine === 'mobile-explore') {
      if (!selectedBuild) {
        setLaunchError('No verified local APK build found yet. Run "Flutter App Build" first.');
        return;
      }
      input.buildJobId = selectedBuild.buildJobId;
      input.buildSha256 = selectedBuild.buildSha256;
      input.strategy = strategy;
      input.persona = persona;
      input.displayOverride =
        displayOverride === 'persona' || displayOverride === 'off'
          ? displayOverride
          : displayOverride === 'dark'
            ? {night: true}
            : {
                fontScale: displayOverride.replace('-dark', ''),
                ...(displayOverride.endsWith('-dark') ? {night: true} : {}),
              };
      input.systemOne = {mode: systemOneMode};
      input.sweepAllRoutes = sweepAllRoutes;
      input.autoUxReview = autoUxReview;
      input.adaptabilityPass = adaptabilityPass;
      if (faultProfile !== 'none') input.faultProfile = faultProfile;
      if (selectedMissionIds.length) input.missionIds = selectedMissionIds;
      input.maxSteps = Math.max(5, Math.min(300, Number(maxSteps) || 40));
      if (maxMinutes) input.maxMinutes = Math.max(0.5, Math.min(30, Number(maxMinutes) || 6));
      input.exportDartTest = true;
    } else if (engine === 'mobile-flow') {
      if (!selectedBuild) {
        setLaunchError('No verified local APK build found yet. Run "Flutter App Build" first.');
        return;
      }
      input.buildJobId = selectedBuild.buildJobId;
      input.buildSha256 = selectedBuild.buildSha256;
      if (flowPath.trim()) {
        const stem = flowPath.trim().replace(/^.*\//, '').replace(/\.ya?ml$/i, '');
        if (stem) scenarioIdOverride = stem;
        input.flowPath = flowPath.trim();
      }
    } else if (engine === 'apk-audit') {
      if (!selectedBuild) {
        setLaunchError('No verified local APK build found yet. Run "Flutter App Build" first.');
        return;
      }
      input.buildJobId = selectedBuild.buildJobId;
      input.buildSha256 = selectedBuild.buildSha256;
    } else if (engine === 'android-profile') {
      input.seconds = 5;
      input.operation = profileOp;
    } else if (engine === 'api-coverage') {
      input.concurrency = 4;
      input.safeDestructiveProbe = true;
    } else if (engine === 'flutter-build') {
      const tgt = matchingTargets.find((t: any) => t.id === targetId) ?? matchingTargets[0];
      const firstFlavor = tgt?.flavors ? Object.keys(tgt.flavors)[0] : undefined;
      if (firstFlavor) input.flavor = firstFlavor;
      input.mode = 'debug';
      if (pinnedSha256.trim()) input.pinnedSha256 = pinnedSha256.trim();
    } else if (engine === 'web') {
      if (maxMinutes) input.maxMinutes = Math.max(1, Math.min(30, Math.round(Number(maxMinutes) || 10)));
    } else if (engine === 'ux-review') {
      input.systemOne = {mode: systemOneMode};
    } else if (engine === 'diagnose') {
      input.systemOne = {mode: systemOneMode};
    } else if (engine === 'investigate') {
      const qText = question.trim() || investigations[0]?.question || '';
      if (!qText) {
        setLaunchError('Enter an investigation question in Advanced options (matching a reviewed recipe).');
        return;
      }
      input.question = qText;
    } else if (engine === 'ws-scenario') {
      if (!wsScenario) {
        setLaunchError('No WebSocket scenario is configured on this target.');
        return;
      }
      input.scenario = wsScenario;
    }

    const payload: Record<string, unknown> = {
      projectId: selectedProject.id,
      environment,
      engine,
      input,
    };
    if (targetId && engine !== 'investigate') payload.targetId = targetId;
    if (scenarioIdOverride) payload.scenarioId = scenarioIdOverride;
    if (needsDevice) {
      payload.deviceId = deviceId;
      const pkg = packageName ?? selectedDeviceObj?.grants?.[0];
      if (pkg) payload.packageName = pkg;
    }

    setSubmitting(true);
    void Promise.resolve(
      action(
        async () => {
          const created = await api('/jobs', payload);
          setLaunchNotice({id: created.id, engine: created.engine ?? engine});
        },
        {rethrow: true},
      ),
    )
      .catch(err => setLaunchError(String((err as Error)?.message ?? err)))
      .finally(() => setSubmitting(false));
  };

  const allJobs: any[] = data.jobs ?? [];
  const activeJobs = useMemo(
    () => allJobs.filter(j => j.status === 'running' || j.status === 'queued'),
    [allJobs],
  );

  const filteredJobs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allJobs.filter(j => {
      if (statusFilter === 'running' && j.status !== 'running' && j.status !== 'queued') return false;
      if (statusFilter !== 'all' && statusFilter !== 'running' && j.status !== statusFilter) return false;
      if (categoryFilter !== 'all' && engineCategory(j.engine) !== categoryFilter) return false;
      if (q) {
        const projName = projectById.get(j.project_id)?.name ?? '';
        const hay = `${j.id} ${j.engine} ${humanEngine(j.engine)} ${projName} ${j.status} ${j.result?.summary ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allJobs, statusFilter, categoryFilter, search, projectById]);

  const selectedPreset = QUICK_PRESETS.some(p => p.id === engine);

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <h1>Runs</h1>
          <p className="page-subtitle">
            Start a new test run with one click, watch live progress, or inspect results and step replays.
          </p>
        </div>
        <div className="page-actions">
          <span className="chip chip-warn">
            <IconShield size={13} /> Local stack only · Production disabled
          </span>
        </div>
      </div>

      {/* Friendly Quick-Run Launcher Card */}
      <section className="card">
        <div className="card-header">
          <div>
            <h2>Quick Test Launcher</h2>
            <p className="muted small-copy">
              Pick what you want to check. TestingAgent handles devices, builds, and safe test accounts automatically.
            </p>
          </div>
          {!projectName && projectList.length > 1 && (
            <label className="row-gap small-copy">
              <span className="muted">Project</span>
              <select value={projectId} onChange={e => setProjectId(e.target.value)}>
                {projectList.map((p: any) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
          )}
        </div>

        <div className="card-body stack">
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(185px, 100%), 1fr))',
              gap: '10px',
            }}
          >
            {presets.map(preset => {
              const active = engine === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={'preset-card' + (active ? ' selected' : '')}
                  onClick={() => {
                    setEngine(preset.id);
                    setLaunchError('');
                  }}
                >
                  <div className="row-between" style={{width: '100%'}}>
                    <span style={{color: active ? 'var(--accent)' : 'var(--ink-secondary)'}}>{preset.icon}</span>
                    {active && <span className="chip chip-info">Selected</span>}
                  </div>
                  <strong style={{fontSize: '13.5px', color: 'var(--ink)'}}>{preset.title}</strong>
                  <span className="muted small-copy">{preset.subtitle}</span>
                </button>
              );
            })}
          </div>

          <form onSubmit={launchRun} className="stack">
            <div className="form-grid">
              <label className="field">
                More test types
                <select
                  value={selectedPreset ? '' : engine}
                  onChange={e => {
                    if (e.target.value) {
                      setEngine(e.target.value);
                      setLaunchError('');
                    }
                  }}
                >
                  <option value="">
                    {selectedPreset ? `Using preset: ${humanEngine(engine, true)} (choose another…)` : 'Choose test type…'}
                  </option>
                  {moreEngines.map(m => (
                    <option key={m.id} value={m.id}>
                      {humanEngine(m.id)} ({m.id})
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                Environment
                <select value={environment} onChange={e => setEnvironment(e.target.value)}>
                  {projectEnvs.map((env: any) => {
                    const isProd = env.kind === 'production';
                    return (
                      <option key={env.id ?? env.name} value={env.name} disabled={isProd}>
                        {env.name} ({env.kind}){isProd ? ' — disabled' : ''}
                      </option>
                    );
                  })}
                </select>
              </label>

              {matchingTargets.length > 0 && (
                <label className="field">
                  Target
                  <select value={targetId} onChange={e => setTargetId(e.target.value)}>
                    {matchingTargets.map((t: any) => (
                      <option key={t.id} value={t.id}>
                        {t.id} ({t.kind})
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {needsDevice && (
                <label className="field">
                  Phone or Emulator
                  <select value={deviceId} onChange={e => setDeviceId(e.target.value)}>
                    {!devices.length && <option value="">No connected Android device with a grant</option>}
                    {devices.map((d: any) => {
                      const info = parseDeviceInfo(d);
                      const grantsCount = d.grants?.length ?? 0;
                      return (
                        <option key={d.id} value={d.id}>
                          {info.connected ? '● ' : '○ '}
                          {info.title} · {info.serial}
                          {grantsCount > 0 ? ` · ${grantsCount} app(s)` : ' · no grants'}
                        </option>
                      );
                    })}
                  </select>
                  {selectedDeviceObj && (
                    <span className="field-hint">
                      {parseDeviceInfo(selectedDeviceObj).title} · {parseDeviceInfo(selectedDeviceObj).serial}
                    </span>
                  )}
                </label>
              )}

              {needsBuild && (
                <label className="field">
                  Verified APK Build
                  <select
                    value={selectedBuildKey}
                    onChange={e => setSelectedBuildKey(e.target.value)}
                    disabled={!availableBuilds.length}
                  >
                    {!availableBuilds.length && <option value="">No verified local build yet</option>}
                    {availableBuilds.map(b => (
                      <option key={`${b.buildJobId}:${b.buildSha256}`} value={`${b.buildJobId}:${b.buildSha256}`}>
                        {b.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {engine === 'ws-scenario' && wsScenarios.length > 0 && (
                <label className="field">
                  WebSocket Scenario
                  <select value={wsScenario} onChange={e => setWsScenario(e.target.value)}>
                    {wsScenarios.map((s: any) => (
                      <option key={s.id} value={s.id}>{s.id} ({s.path})</option>
                    ))}
                  </select>
                </label>
              )}
            </div>

            {needsBuild && !availableBuilds.length && (
              <div className="alert alert-warn">
                <IconAlert size={16} />
                <div className="row-between" style={{flex: 1}}>
                  <span>No verified local Android build is ready yet. Build the local debug APK first so mobile tests can install it safely.</span>
                  <button type="button" className="btn btn-secondary btn-xs" onClick={() => setEngine('flutter-build')}>
                    Switch to Flutter Build
                  </button>
                </div>
              </div>
            )}

            {/* Collapsible Engineering Advanced Options */}
            <details className="card-subtle">
              <summary className="row-gap" style={{cursor: 'pointer', fontWeight: 600, fontSize: '13px'}}>
                <IconSliders size={14} /> Advanced options
                <span className="muted" style={{fontWeight: 400}}>
                  (strategy, persona, exploration limits, build overrides, investigation inputs)
                </span>
              </summary>

              <div className="stack" style={{marginTop: '14px'}}>
                <div className="form-grid">
                  <label className="field">
                    Strategy
                    <select value={strategy} onChange={e => setStrategy(e.target.value as 'rule' | 'fast-check' | 'ai')}>
                      <option value="rule">rule · Deterministic state-graph frontier</option>
                      <option value="fast-check">fast-check · Property-based &amp; shrinking</option>
                      <option value="ai">ai · Hybrid AI-guided planner</option>
                    </select>
                  </label>

                  <label className="field">
                    User Persona
                    <select value={persona} onChange={e => setPersona(e.target.value as any)}>
                      <option value="default">default · Balanced explorer</option>
                      <option value="first-time-user">first-time-user · Empty states &amp; Back flows</option>
                      <option value="unicode-a11y">unicode-a11y · Unicode &amp; accessibility focus</option>
                      <option value="impatient-buyer">impatient-buyer · Rapid checkout &amp; double-tap</option>
                      <option value="edge-input">edge-input · Boundary numbers &amp; special text</option>
                    </select>
                  </label>

                  <label className="field">
                    Display Override (ta-* AVD only)
                    <select value={displayOverride} onChange={e => setDisplayOverride(e.target.value as any)}>
                      <option value="persona">persona default (unicode-a11y: 200% + dark)</option>
                      <option value="off">off · no display change</option>
                      <option value="1.3">font 130%</option>
                      <option value="2.0">font 200%</option>
                      <option value="2.0-dark">font 200% + dark</option>
                      <option value="dark">dark mode only</option>
                    </select>
                    {selectedDeviceObj && selectedDeviceObj.kind !== 'emulator' && (
                      <span className="field-hint">Physical phone selected: display overrides are safely skipped.</span>
                    )}
                  </label>

                  <label className="field">
                    System One Mode
                    <select value={systemOneMode} onChange={e => setSystemOneMode(e.target.value as any)}>
                      <option value="shadow">shadow · record decisions only</option>
                      <option value="off">off</option>
                      <option value="act">act · confident stall/new-route picks</option>
                    </select>
                  </label>

                  <label className="field">
                    Max Steps
                    <input
                      type="number"
                      min={5}
                      max={300}
                      value={maxSteps}
                      onChange={e => setMaxSteps(Number(e.target.value))}
                    />
                  </label>

                  <label className="field">
                    Max Minutes
                    <input
                      type="number"
                      min={1}
                      max={30}
                      step={0.5}
                      value={maxMinutes}
                      onChange={e => setMaxMinutes(Number(e.target.value))}
                    />
                  </label>

                  <label className="field">
                    Network Fault Profile
                    <select value={faultProfile} onChange={e => setFaultProfile(e.target.value as any)}>
                      <option value="none">none · Normal local network</option>
                      <option value="slow-3g">slow-3g · 800 ms latency &amp; double-tap guard</option>
                      <option value="http-500">http-500 · Server error &amp; retry recovery</option>
                      <option value="timeout">timeout · Infinite-spinner guard (12 s)</option>
                    </select>
                  </label>

                  <label className="field">
                    Profile Mode (android-profile)
                    <select value={profileOp} onChange={e => setProfileOp(e.target.value as 'observe' | 'cold-start')}>
                      <option value="observe">observe (foreground 5 s)</option>
                      <option value="cold-start">cold-start (force-stop + launch 5 s)</option>
                    </select>
                  </label>

                  <label className="field">
                    Build Job ID Override
                    <input
                      type="text"
                      placeholder="Optional UUID from a passed flutter-build"
                      value={customBuildJobId}
                      onChange={e => setCustomBuildJobId(e.target.value)}
                    />
                  </label>

                  <label className="field">
                    Flow Path / Name (mobile-flow)
                    <input
                      type="text"
                      placeholder="e.g. startup or flows/checkout.yaml"
                      value={flowPath}
                      onChange={e => setFlowPath(e.target.value)}
                    />
                  </label>

                  <label className="field">
                    TLS Pin SHA-256 (flutter-build)
                    <input
                      type="text"
                      pattern="[a-fA-F0-9]{64}"
                      placeholder="64-hex SHA-256 of local TLS certificate"
                      value={pinnedSha256}
                      onChange={e => setPinnedSha256(e.target.value)}
                    />
                  </label>

                  <label className="field form-full">
                    Investigation Question (investigate)
                    <input
                      type="text"
                      list="ta-investigations"
                      placeholder="Enter a reviewed investigation question…"
                      value={question}
                      onChange={e => setQuestion(e.target.value)}
                    />
                    <datalist id="ta-investigations">
                      {investigations.map((inv: any) => (
                        <option key={inv.id} value={inv.question} />
                      ))}
                    </datalist>
                  </label>
                </div>

                <div className="row-gap">
                  <label className="checkbox-row">
                    <input type="checkbox" checked={sweepAllRoutes} onChange={e => setSweepAllRoutes(e.target.checked)} />
                    <span>Sweep all registered Flutter routes (`sweepAllRoutes`)</span>
                  </label>
                  <label className="checkbox-row">
                    <input type="checkbox" checked={autoUxReview} onChange={e => setAutoUxReview(e.target.checked)} />
                    <span>Auto-chain Visual UX Review (`autoUxReview`)</span>
                  </label>
                  <label className="checkbox-row">
                    <input type="checkbox" checked={adaptabilityPass} onChange={e => setAdaptabilityPass(e.target.checked)} />
                    <span>Font 1.3× &amp; Dark Mode pass (`adaptabilityPass`)</span>
                  </label>
                </div>

                {availableMissions.length > 0 && (
                  <div className="stack-sm">
                    <div className="eyebrow">Check-and-Balance Missions ({selectedMissionIds.length} selected)</div>
                    <div className="form-grid">
                      {availableMissions.map((m: any) => (
                        <label key={m.id} className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={selectedMissionIds.includes(m.id)}
                            onChange={() => toggleMission(m.id)}
                          />
                          <span>
                            <strong>{m.name}</strong> <small className="muted">({m.role})</small>
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </details>

            <div className="row-between">
              <div className="small-copy muted">
                Selected check: <strong>{humanEngine(engine)}</strong> (<code>{engine}</code>)
              </div>
              <button type="submit" className="btn btn-primary" disabled={!projectList.length || submitting}>
                <IconPlay size={15} /> {submitting ? 'Starting…' : `Start ${humanEngine(engine, true)}`}
              </button>
            </div>
          </form>

          {launchError && (
            <div className="alert alert-error" role="alert">
              <IconAlert size={16} />
              <span>{launchError}</span>
            </div>
          )}

          {launchNotice && (
            <div className="alert alert-ok" role="status">
              <IconCheckSquare size={16} />
              <span>
                Queued <strong>{humanEngine(launchNotice.engine)}</strong> run{' '}
                <button type="button" className="link-btn mono" onClick={() => handleOpenRun(launchNotice.id)}>
                  {launchNotice.id.slice(0, 8)}
                </button>
                .
              </span>
            </div>
          )}
        </div>
      </section>

      {/* Active Runs Live Strip */}
      {activeJobs.length > 0 && (
        <section className="card">
          <div className="card-header">
            <div className="row-gap">
              <span className={'live-pill ' + (live?.connected ? 'on' : 'off')}>
                <span className="live-dot" />
                {live?.connected ? 'Live updates' : 'Active runs'}
              </span>
              <h2>Active Runs ({activeJobs.length})</h2>
            </div>
          </div>
          <div className="card-body stack-sm">
            {activeJobs.map((j: any) => {
              const steps = live?.steps?.[j.id] ?? [];
              const latestStep = steps.length ? steps[steps.length - 1] : null;
              const projName = projectById.get(j.project_id)?.name ?? '—';
              return (
                <div key={j.id} className="list-row">
                  <div className="stack-sm min-w-0" style={{flex: 1}}>
                    <div className="row-gap">
                      <Badge value={j.status} />
                      <strong>{humanEngine(j.engine)}</strong>
                      <code className="muted">{j.id.slice(0, 8)}</code>
                      <span className="chip">{projName}</span>
                      <span className="muted small-copy">Started {ago(j.created_at)}</span>
                    </div>
                    <div className="small-copy muted truncate">
                      {latestStep
                        ? formatLiveStep(latestStep)
                        : j.status === 'queued'
                          ? 'Waiting in queue for a matching worker…'
                          : 'Running checks…'}
                    </div>
                  </div>
                  <div className="row-gap">
                    <button type="button" className="btn btn-secondary btn-xs" onClick={() => handleOpenRun(j.id)}>
                      Inspect
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger-soft btn-xs"
                      onClick={() => void action(() => api('/jobs/' + j.id + '/cancel', {}))}
                    >
                      Stop
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Run History Card */}
      <section className="card">
        <div className="card-header">
          <div>
            <h2>Run History</h2>
            <p className="muted small-copy">
              Showing {filteredJobs.length} of {allJobs.length} recent test runs.
            </p>
          </div>
        </div>
        <div className="card-body stack">
          <div className="filter-bar">
            <div className="search-wrap">
              <IconSearch size={15} />
              <input
                type="search"
                placeholder="Search runs by ID, test type, project, summary…"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
            </div>

            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value as any)}
            >
              <option value="all">All statuses</option>
              <option value="passed">Passed</option>
              <option value="failed">Failed</option>
              <option value="running">Running / Queued</option>
              <option value="blocked">Blocked</option>
            </select>

            <select
              aria-label="Filter by test area"
              value={categoryFilter}
              onChange={e => setCategoryFilter(e.target.value as any)}
            >
              <option value="all">All categories</option>
              <option value="Mobile">Mobile</option>
              <option value="Web">Web</option>
              <option value="API">API</option>
              <option value="UX">UX</option>
              <option value="Analysis">Analysis &amp; Security</option>
            </select>
          </div>

          {!filteredJobs.length ? (
            <EmptyState
              icon={<IconBug size={24} />}
              title={allJobs.length ? 'No matching runs' : 'No runs recorded yet'}
              body={
                allJobs.length
                  ? 'Adjust your search or status filters to see earlier test runs.'
                  : 'Launch a quick test above to run your first automated check.'
              }
            />
          ) : (
            <Scroll>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Test</th>
                    <th>Project</th>
                    <th>Status</th>
                    <th>Summary</th>
                    <th>Started</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredJobs.map((j: any) => {
                    const projName = projectById.get(j.project_id)?.name ?? '—';
                    const canCancel = j.status === 'queued' || j.status === 'running';
                    const canReproduce =
                      ['passed', 'failed', 'blocked'].includes(j.status) &&
                      !j.device_id &&
                      OBSERVE_ENGINE_SET.has(j.engine) &&
                      j.input?.mutatingHttp !== true &&
                      j.input?.clearState !== true;
                    const isReplayable = REPLAYABLE_ENGINES.has(j.engine);
                    const summaryText = j.result?.summary || (canCancel ? 'In progress…' : 'Awaiting summary');
                    return (
                      <tr key={j.id}>
                        <td style={{minWidth: '170px'}}>
                          <div style={{fontWeight: 600}}>{humanEngine(j.engine, true)}</div>
                          <div className="row-gap small-copy muted">
                            <code className="mono">{j.id.slice(0, 8)}</code>
                            {j.input?.scheduled?.schedule && <span className="chip">scheduled</span>}
                          </div>
                        </td>
                        <td>
                          <span className="chip">{projName}</span>
                        </td>
                        <td>
                          <Badge value={j.status} />
                        </td>
                        <td style={{minWidth: '240px', maxWidth: '460px'}}>
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => handleOpenRun(j.id)}
                            style={{
                              display: '-webkit-box',
                              WebkitLineClamp: 2,
                              WebkitBoxOrient: 'vertical',
                              overflow: 'hidden',
                              fontWeight: 500,
                              color: 'var(--ink-secondary)',
                            }}
                          >
                            {summaryText}
                          </button>
                        </td>
                        <td className="tabular" style={{whiteSpace: 'nowrap'}}>
                          <span className="muted small-copy">{ago(j.created_at)}</span>
                        </td>
                        <td>
                          <div className="row-gap">
                            {isReplayable && openReplay && (
                              <button
                                type="button"
                                className="btn btn-primary btn-xs"
                                onClick={() => openReplay(j.id)}
                              >
                                <IconFilm size={12} /> Replay
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              onClick={() => handleOpenRun(j.id)}
                            >
                              Inspect
                            </button>
                            {canReproduce && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                onClick={() => void action(() => api('/jobs/' + j.id + '/reproduce', {}))}
                              >
                                Re-run
                              </button>
                            )}
                            {canCancel && (
                              <button
                                type="button"
                                className="btn btn-danger-soft btn-xs"
                                onClick={() => void action(() => api('/jobs/' + j.id + '/cancel', {}))}
                              >
                                Stop
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </Scroll>
          )}
        </div>
      </section>
    </div>
  );
}

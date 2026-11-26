import React, {useState} from 'react';
import {v2Projects} from '../api.ts';
import {Badge, EmptyState, Modal} from '../components.tsx';
import {KnowledgePanel} from './Knowledge.tsx';

export function Projects({
  data,
  projectName,
  onSelectProject,
  action,
  api,
  busy,
}: {
  data: any;
  projectName?: string;
  onSelectProject?: (name: string) => void;
  action: (fn: () => Promise<any>) => Promise<void> | void;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  busy: boolean;
}) {
  const [showLegacy, setShowLegacy] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [expanded, setExpanded] = useState<string>(projectName || '');

  const allProjects: any[] = Array.isArray(data.projects) ? data.projects : [];
  const mainProjects = v2Projects(allProjects);
  const legacyProjects = allProjects.filter(p => p.config?.schemaVersion !== 2);
  const activeExpanded = expanded || projectName || mainProjects[0]?.name || '';

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <h1>Projects</h1>
          <p className="page-subtitle">
            Registered target apps, their Feature Maps, playbook skills, and auto-learned QA knowledge.
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowAdd(true)}>
            + Register quick web project
          </button>
        </div>
      </div>

      {!mainProjects.length ? (
        <EmptyState
          title="No v2 projects registered"
          body="Scaffold and register a target manifest with: testingagent init --quick --url http://127.0.0.1:PORT"
        />
      ) : (
        <div className="stack">
          {mainProjects.map((p: any) => {
            const isOpen = activeExpanded === p.name;
            const targets: any[] = Array.isArray(p.config?.targets) ? p.config.targets : [];
            const schedules: any[] = Array.isArray(p.config?.schedules) ? p.config.schedules : [];
            const stackTags: string[] = Array.isArray(p.config?.stackTags) ? p.config.stackTags : [];
            return (
              <div className="card" key={p.id}>
                <div className="card-header">
                  <div className="min-w-0">
                    <div className="row-gap">
                      <h2>{p.name}</h2>
                      {projectName === p.name && <Badge value="connected" label="Active workspace" />}
                      <span className="chip">{targets.length} target(s)</span>
                      <span className="chip">{schedules.length} schedule(s)</span>
                    </div>
                    {stackTags.length > 0 && (
                      <div className="row-gap" style={{marginTop: 6}}>
                        {stackTags.map(t => <span key={t} className="chip chip-info">{t}</span>)}
                      </div>
                    )}
                  </div>
                  <div className="row-gap">
                    {onSelectProject && projectName !== p.name && (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => onSelectProject(p.name)}>
                        Switch to project
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setExpanded(isOpen ? '__none__' : p.name)}
                    >
                      {isOpen ? 'Hide knowledge' : 'Inspect features & knowledge'}
                    </button>
                  </div>
                </div>
                {isOpen && (
                  <div className="card-body">
                    <KnowledgePanel project={p.name} api={api} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="card-subtle">
        <div className="row-between">
          <div>
            <strong>Add a full-stack target project</strong>
            <p className="small-copy muted" style={{marginTop: 2}}>
              Register a full manifest via CLI: <code>testingagent project add --file targets/&lt;name&gt;/project.json</code> or quick-scaffold with <code>testingagent init --quick --url http://127.0.0.1:PORT</code>.
            </p>
          </div>
          {legacyProjects.length > 0 && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowLegacy(v => !v)}>
              {showLegacy ? 'Hide legacy/probe projects' : `Show ${legacyProjects.length} legacy / probe project(s)`}
            </button>
          )}
        </div>
      </div>

      {showLegacy && legacyProjects.length > 0 && (
        <div className="stack-sm">
          <h3>Legacy &amp; Verification Fixture Projects ({legacyProjects.length})</h3>
          <div className="list-stack">
            {legacyProjects.map((p: any) => (
              <div className="list-row" key={p.id}>
                <div className="min-w-0">
                  <strong>{p.name}</strong>
                  <div className="small-copy muted">{p.config?.baseUrl || p.config?.packageName || 'Legacy target'}</div>
                </div>
                <div className="row-gap">
                  {(p.config?.packageName ? ['maestro', 'artemis'] : ['playwright']).map((engine: string) => (
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      disabled={busy}
                      key={engine}
                      onClick={() =>
                        void action(() =>
                          api('/jobs', {
                            projectId: p.id,
                            engine,
                            deviceId: p.config.packageName ? data.devices?.[0]?.id : undefined,
                            input: {},
                          }),
                        )
                      }
                    >
                      Run {engine}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <RegisterProjectModal
        open={showAdd}
        onClose={() => setShowAdd(false)}
        onSave={v => {
          setShowAdd(false);
          void action(() => api('/projects', v));
        }}
      />
    </div>
  );
}

function RegisterProjectModal({open, onClose, onSave}: {open: boolean; onClose: () => void; onSave: (v: any) => void}) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');

  return (
    <Modal
      open={open}
      title="Register quick web project"
      subtitle="Adds a simple local loopback URL for quick browser smoke tests."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!name.trim() || !url.trim()}
            onClick={() => {
              onSave({name: name.trim(), baseUrl: url.trim(), repairPolicy: 'branch'});
              setName('');
              setUrl('');
            }}
          >
            Register project
          </button>
        </>
      }
    >
      <div className="stack">
        <label className="field">
          Project name
          <input type="text" placeholder="my-local-app" value={name} onChange={e => setName(e.target.value)} />
        </label>
        <label className="field">
          Local URL
          <input type="url" placeholder="http://127.0.0.1:3000" value={url} onChange={e => setUrl(e.target.value)} />
        </label>
      </div>
    </Modal>
  );
}

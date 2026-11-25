import React, {useState} from 'react';
import {KnowledgePanel} from './Knowledge.tsx';


export function Projects({data, action, api, busy}: {data: any; action: (fn: () => Promise<any>) => void; api: (u: string, b?: unknown) => Promise<any>; busy: boolean}) {
  return (
    <section>
      <h1>Projects</h1>
      {data.projects.map((p: any) => (
        <article className="row" key={p.id}>
          <div>
            <h2>{p.name}</h2>
            <p>{p.config.schemaVersion === 2 ? `${p.config.targets?.length ?? 0} targets · ${p.config.schedules?.length ?? 0} schedules · ${(p.config.stackTags ?? []).join(', ')}` : p.config.baseUrl || p.config.packageName}</p>
            <small>Repair policy: {p.config.repairPolicy}</small>
            {p.config.schemaVersion === 2 && <KnowledgePanel project={p.name} api={api} />}
          </div>
          {p.config.schemaVersion !== 2 && <div>{(p.config.packageName ? ['maestro', 'artemis'] : ['playwright']).map((engine: string) => (
            <button disabled={busy} key={engine} onClick={() => action(() => api('/jobs', {projectId: p.id, engine, deviceId: p.config.packageName ? data.devices[0]?.id : undefined, input: {}}))}>Run {engine}</button>
          ))}</div>}
        </article>
      ))}
      <h2>Register a Phase 1 project</h2>
      <ProjectForm onSave={v => action(() => api('/projects', v))} />
      <p>Phase A targets use a manifest: <code>testingagent project add --file targets/&lt;name&gt;/project.json</code>.</p>
    </section>
  );
}

function ProjectForm({onSave}: {onSave: (v: any) => void}) {
  const [name, setName] = useState(''), [url, setUrl] = useState('');
  return (
    <form onSubmit={e => {
      e.preventDefault();
      onSave({name, baseUrl: url, repairPolicy: 'branch'});
    }}>
      <label>Name<input required value={name} onChange={e => setName(e.target.value)} /></label>
      <label>URL<input type="url" required value={url} onChange={e => setUrl(e.target.value)} /></label>
      <button>Register</button>
    </form>
  );
}

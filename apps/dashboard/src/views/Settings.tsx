import React, {useState} from 'react';

export function Settings({data, action, api, show}: {data: any; action: (fn: () => Promise<any>) => void; api: (u: string, b?: unknown, m?: string) => Promise<any>; show: (d: any) => void}) {
  return (
    <section>
      <h1>Settings</h1>
      <BudgetForm value={data.budget} onSave={v => action(() => api('/settings/budget', v, 'PUT'))} />
      <p>Free-only: <strong>{String(data.budget.freeOnly)}</strong> · paid spend caps (USD): day {data.budget.dailyUsd ?? 0}, month {data.budget.monthlyUsd ?? 0}, job {data.budget.perJobUsd ?? 0} · zero-data-retention required for paid: {String(data.budget.requireZdrForPaid ?? true)}</p>
      <h2>Model roles</h2>
      <pre>{JSON.stringify(data.models, null, 2)}</pre>
      <button onClick={() => action(async () => show({title: 'Model capability validation', result: {summary: 'Catalog refreshed; configured aliases unchanged'}, capabilities: await api('/models/refresh', {})}))}>Validate provider capabilities</button>
    </section>
  );
}

function BudgetForm({value, onSave}: {value: any; onSave: (v: any) => void}) {
  const [limit, setLimit] = useState(value.limitUsd), [parallel, setParallel] = useState(value.maxParallel);
  return (
    <form onSubmit={e => {
      e.preventDefault();
      onSave({...value, limitUsd: Number(limit), maxParallel: Number(parallel)});
    }}>
      <label>Application budget (USD)<input type="number" min="0" step="0.1" value={limit} onChange={e => setLimit(e.target.value)} /></label>
      <label>Parallel model calls<input type="number" min="1" max="10" value={parallel} onChange={e => setParallel(e.target.value)} /></label>
      <button>Save budget</button>
    </form>
  );
}

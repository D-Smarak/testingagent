import {Classification} from './Classification.tsx';
import {SavedSecretsCard} from './SessionSecrets.tsx';
import React, {useEffect, useState} from 'react';
import {Badge, Scroll, StatCard} from '../components.tsx';
import {IconRefresh, IconShield} from '../icons.tsx';

const ROLE_DESCRIPTIONS: Record<string, {label: string; desc: string}> = {
  explorer: {label: 'App Explorer', desc: 'Navigates unfamiliar screens, fills forms, and recovers from stalls.'},
  vision: {label: 'Visual UX Reviewer', desc: 'Inspects screenshots for clipping, contrast issues, and broken layouts.'},
  verification: {label: 'Independent Verifier', desc: 'Double-checks complex bugs and structured evidence.'},
  coding: {label: 'Root-Cause & Fix Helper', desc: 'Diagnoses confirmed bugs against source files and logs.'},
  triage: {label: 'Fast Triage', desc: 'Classifies findings and summarizes noisy logs quickly.'},
  escalation: {label: 'Escalation Fallback', desc: 'Handles difficult cases when lighter models need backup.'},
};

export function Settings({
  data,
  action,
  api,
  projectName,
}: {
  projectName?: string;
  data: any;
  action: (fn: () => Promise<any>) => Promise<void> | void;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
}) {
  const [capabilities, setCapabilities] = useState<any[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [savedMsg, setSavedMsg] = useState('');

  const budget = data.budget ?? {};
  const models: Record<string, string> = data.models && typeof data.models === 'object' ? data.models : {};

  async function validateProviders() {
    setChecking(true);
    try {
      const res = await api('/models/refresh', {});
      setCapabilities(Array.isArray(res) ? res : []);
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="page-subtitle">
            Safety guardrails, budget caps, parallel execution limits, and active AI model assignments.
          </p>
        </div>
      </div>

      <div className="stat-grid">
        <StatCard
          label="Cost Mode"
          value={budget.freeOnly ? '$0 Free Only' : 'Paid Enabled'}
          meta={budget.requireZdrForPaid !== false ? 'Zero-data-retention required for paid' : 'Standard routing'}
          tone={budget.freeOnly ? 'ok' : 'warn'}
        />
        <StatCard label="Budget Cap" value={`$${Number(budget.limitUsd ?? 0).toFixed(2)}`} meta="Total local limit" />
        <StatCard label="Parallel Calls" value={budget.maxParallel ?? 1} meta="Max concurrent model requests" />
        <StatCard label="Request Timeout" value={`${budget.requestTimeoutSeconds ?? 120}s`} meta={`Max ${budget.maxOutputTokens ?? 4096} output tokens`} />
      </div>

      <Classification api={api} />

      {projectName && <SavedSecretsCard projectName={projectName} api={api} />}

      <div className="card">
        <div className="card-header">
          <div>
            <h2>Budget &amp; Concurrency</h2>
            <p className="small-copy muted">Changes apply immediately to new test runs and model requests.</p>
          </div>
          {budget.freeOnly && (
            <span className="chip chip-ok">
              <IconShield size={12} /> Free-tier guard active
            </span>
          )}
        </div>
        <div className="card-body stack">
          <BudgetForm
            value={budget}
            onSave={v =>
              void action(async () => {
                await api('/settings/budget', v, 'PUT');
                setSavedMsg('Budget settings saved.');
                setTimeout(() => setSavedMsg(''), 2500);
              })
            }
          />
          {savedMsg && <div className="alert alert-ok small-copy">{savedMsg}</div>}
          <div className="small-copy muted">
            Paid spend caps (inactive while Free-Only is on): Daily ${budget.dailyUsd ?? 0} · Monthly ${budget.monthlyUsd ?? 0} · Per-job ${budget.perJobUsd ?? 0}.
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <div>
            <h2>Assigned AI Models by Task</h2>
            <p className="small-copy muted">Each QA role uses a dedicated model pool with automatic free-tier failover.</p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void validateProviders()} disabled={checking}>
            <IconRefresh size={14} /> {checking ? 'Validating…' : 'Validate provider capabilities'}
          </button>
        </div>
        <div className="card-body stack">
          <div className="grid-3">
            {Object.entries(models).filter(([, modelId]) => typeof modelId === 'string').map(([role, modelId]) => {
              const meta = ROLE_DESCRIPTIONS[role] ?? {label: role, desc: 'Configured task role.'};
              const provider = String(modelId).includes(':')
                ? String(modelId).split(':')[0]
                : String(modelId).includes('/')
                  ? String(modelId).split('/')[0]
                  : 'local';
              return (
                <div key={role} className="card-subtle stack-sm" style={{gap: 6}}>
                  <div className="row-between">
                    <strong>{meta.label}</strong>
                    <span className="chip chip-info">{provider}</span>
                  </div>
                  <code className="mono">{String(modelId)}</code>
                  <p className="small-copy muted">{meta.desc}</p>
                </div>
              );
            })}
          </div>

          {capabilities && (
            <div className="stack-sm" style={{marginTop: 8}}>
              <h3>Live Provider Check Results</h3>
              <Scroll>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Role</th>
                      <th>Model</th>
                      <th>Provider</th>
                      <th>Status</th>
                      <th>Capabilities</th>
                      <th>Notes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {capabilities.map((c: any, idx: number) => (
                      <tr key={`${c.role}-${c.id}-${idx}`}>
                        <td><strong>{ROLE_DESCRIPTIONS[c.role]?.label ?? c.role}</strong></td>
                        <td><code>{c.id}</code></td>
                        <td>{c.provider || '—'}</td>
                        <td><Badge value={c.available ? 'passed' : 'blocked'} label={c.available ? 'Available' : 'Unavailable'} /></td>
                        <td className="small-copy">
                          {[c.toolCalling ? 'Tools' : null, Array.isArray(c.inputModalities) && c.inputModalities.includes('image') ? 'Vision' : null]
                            .filter(Boolean)
                            .join(' · ') || 'Text'}
                        </td>
                        <td className="small-copy muted">{c.note || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Scroll>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function BudgetForm({value, onSave}: {value: any; onSave: (v: any) => void}) {
  const [limit, setLimit] = useState(value?.limitUsd ?? 10);
  const [parallel, setParallel] = useState(value?.maxParallel ?? 2);

  useEffect(() => {
    if (value?.limitUsd !== undefined) setLimit(value.limitUsd);
    if (value?.maxParallel !== undefined) setParallel(value.maxParallel);
  }, [value?.limitUsd, value?.maxParallel]);

  return (
    <form
      className="form-grid"
      onSubmit={e => {
        e.preventDefault();
        onSave({...value, limitUsd: Number(limit), maxParallel: Number(parallel)});
      }}
    >
      <label className="field">
        Application budget (USD)
        <input type="number" min="0" step="0.1" value={limit} onChange={e => setLimit(e.target.value)} />
      </label>
      <label className="field">
        Parallel model calls
        <input type="number" min="1" max="10" value={parallel} onChange={e => setParallel(e.target.value)} />
      </label>
      <div>
        <button type="submit" className="btn btn-primary">Save budget</button>
      </div>
    </form>
  );
}

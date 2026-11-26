import React, {useEffect, useState} from 'react';

/**
 * Failure classification (Momentic Settings → Classification): every new finding is classified automatically, and the
 * owner picks what each category does. Actions only label findings — none are hidden or deleted, and a bug can never
 * be set to heal.
 */
type Api = (url: string, body?: unknown, method?: string) => Promise<any>;
export const CLASS_LABEL: Record<string, string> = {bug: 'Bug', 'application-change': 'Application change', 'test-authorship': 'Test authorship', 'test-setup': 'Test setup',
  infra: 'Infra', 'testingagent-issue': 'TestingAgent issue', other: 'Other'};
const ACTION_HELP: Record<string, string> = {fail: 'Fail — needs review', warn: 'Warn — shown as a warning', heal: 'Heal — queue a test fix'};

export function Classification({api}: {api: Api}) {
  const [s, setS] = useState<any>(null);
  const [categories, setCategories] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { api('/settings/classification').then(r => { setS(r.settings); setCategories(r.categories); }).catch(e => setError(e.message)); }, []);
  const save = async (next: any) => {
    setS(next);
    setError('');
    try {
      await api('/settings/classification', next, 'PUT');
      setMsg('Saved. Applies to new findings; reclassify older ones from Findings.');
    } catch (e: any) {
      setError(e.message);
    }
  };
  if (!s) return <div className="card"><div className="card-body muted">{error || 'Loading classification…'}</div></div>;
  return (
    <div className="card">
      <div className="card-header">
        <div>
          <h2>Failure classification</h2>
          <p className="small-copy muted">TestingAgent classifies each new finding, then applies your action for that category. Nothing is hidden: actions only decide how a finding is labelled.</p>
        </div>
      </div>
      <div className="card-body stack-sm">
        <label className="flex items-start gap-3 text-sm">
          <input type="checkbox" checked={s.paused} onChange={e => void save({...s, paused: e.target.checked})} />
          <span><strong>Pause automatic classification</strong><br /><span className="muted">New findings stay unclassified until you turn this off. You can still classify by hand.</span></span>
        </label>
        <table className="data-table">
          <thead><tr><th>Category</th><th>Description</th><th>Action</th></tr></thead>
          <tbody>
            {Object.entries(categories).map(([k, desc]) => (
              <tr key={k}>
                <td><strong>{CLASS_LABEL[k] ?? k}</strong></td>
                <td className="muted text-sm" style={{maxWidth: 420}}>{desc}</td>
                <td>
                  <select aria-label={`Action for ${CLASS_LABEL[k] ?? k}`} value={s.actions[k]} onChange={e => void save({...s, actions: {...s.actions, [k]: e.target.value}})}>
                    {(k === 'bug' ? ['fail', 'warn'] : ['fail', 'warn', 'heal']).map(a => <option key={a} value={a}>{ACTION_HELP[a]}</option>)}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {msg && <div className="small-copy muted" role="status">{msg}</div>}
        {error && <div className="alert alert-error" role="alert">{error}</div>}
      </div>
    </div>
  );
}

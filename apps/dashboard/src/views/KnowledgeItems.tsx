import React, {useEffect, useMemo, useState} from 'react';
import {Plus, Search, Trash2} from 'lucide-react';
import {Modal} from '../components.tsx';

/**
 * Team knowledge (Momentic "Add knowledge"): terms, business rules, navigation hints, test data and intended behaviour
 * that TestingAgent's explorers read on every web and Android session, scoped by platform and environment.
 */
type Api = (url: string, body?: unknown, method?: string) => Promise<any>;
const CATEGORY_LABEL: Record<string, string> = {terminology: 'Terminology', rule: 'Business rule', navigation: 'Navigation', 'test-data': 'Test data', 'known-behavior': 'Intended behaviour'};
const FIELD_HINT: Record<string, {term: string; termHelp: string; definition: string}> = {
  terminology: {term: 'Canonical term', termHelp: 'The word the agent should use and recognise, e.g. "Diamonds".', definition: 'What it means in this app.'},
  rule: {term: 'Rule name', termHelp: 'Short name, e.g. "VAT on orders".', definition: 'The rule, written precisely: the agent checks behaviour against this text as written.'},
  navigation: {term: 'Screen or task', termHelp: 'e.g. "Open the wallet".', definition: 'How to get there or complete it.'},
  'test-data': {term: 'Data name', termHelp: 'e.g. "Test product".', definition: 'Which fixture data or input to use. Never put passwords here — use environment credentials.'},
  'known-behavior': {term: 'Behaviour', termHelp: 'e.g. "Empty cart banner".', definition: 'Why it is intended, so the agent does not report it as a bug.'},
};
const EMPTY = {category: 'terminology', term: '', definition: '', examples: [] as string[], platformScope: 'any', environmentScope: 'any', enabled: true};

export function KnowledgeItems({project, api, environments}: {project: string; api: Api; environments: string[]}) {
  const [items, setItems] = useState<any[]>([]);
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('');
  const [form, setForm] = useState<typeof EMPTY & {id?: string} | null>(null);
  const [error, setError] = useState('');
  const load = () => api(`/projects/${project}/knowledge-items`).then(setItems).catch(e => setError(e.message));
  useEffect(() => { void load(); }, [project]);

  const shown = useMemo(() => items.filter(i => (!category || i.category === category)
    && (!q || `${i.term} ${i.definition}`.toLowerCase().includes(q.toLowerCase()))), [items, q, category]);

  const save = async () => {
    if (!form) return;
    setError('');
    try {
      const body = {category: form.category, term: form.term, definition: form.definition, examples: form.examples.map(e => e.trim()).filter(Boolean),
        platformScope: form.platformScope, environmentScope: form.environmentScope, enabled: form.enabled};
      await api(`/projects/${project}/knowledge-items${form.id ? '/' + form.id : ''}`, body, form.id ? 'PUT' : 'POST');
      setForm(null);
      void load();
    } catch (e: any) {
      setError(e.message);
    }
  };
  const remove = async (id: string) => {
    await api(`/projects/${project}/knowledge-items/${id}`, undefined, 'DELETE').catch(e => setError(e.message));
    void load();
  };
  const hint = FIELD_HINT[form?.category ?? 'terminology'];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="search-wrap" style={{flex: '1 1 240px', maxWidth: 420}}>
          <Search size={15} className="ico" aria-hidden />
          <input type="search" placeholder="Search knowledge…" value={q} onChange={e => setQ(e.target.value)} aria-label="Search knowledge" />
        </label>
        <label className="filter-chip">Category
          <select aria-label="Category filter" value={category} onChange={e => setCategory(e.target.value)}>
            <option value="">Any</option>{Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <button type="button" className="btn btn-primary btn-sm ml-auto" onClick={() => { setError(''); setForm({...EMPTY}); }}><Plus size={14} /> Add knowledge</button>
      </div>
      {error && !form && <div className="alert alert-error" role="alert">{error}</div>}
      <div className="card" style={{padding: 0, overflowX: 'auto'}}>
        <table className="data-table">
          <thead><tr><th>Term</th><th>Category</th><th>Definition</th><th>Scope</th><th /></tr></thead>
          <tbody>
            {shown.map(i => (
              <tr key={i.id} className={`clickable ${i.enabled ? '' : 'stale'}`} tabIndex={0} onClick={() => setForm({id: i.id, category: i.category, term: i.term, definition: i.definition,
                examples: i.examples ?? [], platformScope: i.platform_scope, environmentScope: i.environment_scope, enabled: i.enabled})}>
                <td><strong>{i.term}</strong>{!i.enabled && <div className="muted text-xs">Off</div>}</td>
                <td><span className="pill">{CATEGORY_LABEL[i.category] ?? i.category}</span></td>
                <td className="text-sm" style={{maxWidth: 480}}>{i.definition}{i.examples?.length ? <div className="muted text-xs">e.g. {i.examples.slice(0, 2).join(' · ')}</div> : null}</td>
                <td className="muted text-sm">{i.platform_scope === 'any' ? 'All platforms' : i.platform_scope} · {i.environment_scope === 'any' ? 'all environments' : i.environment_scope}</td>
                <td onClick={e => e.stopPropagation()}>
                  <button type="button" className="btn btn-ghost btn-xs" aria-label={`Delete ${i.term}`} onClick={() => remove(i.id)}><Trash2 size={13} /></button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!shown.length && (
          <div className="empty-state" style={{padding: 28}}>
            {items.length ? 'Nothing matches.' : 'No team knowledge yet. Add product terms, business rules and intended behaviour — every session reads them.'}
          </div>
        )}
      </div>

      {form && (
        <Modal open title={form.id ? 'Edit knowledge' : 'Add knowledge'} subtitle="Knowledge items guide what the agent does and what it reports. Pick a category to see the relevant fields."
          onClose={() => setForm(null)} width={620}
          footer={<><button type="button" className="btn" onClick={() => setForm(null)}>Cancel</button>
            <button type="button" className="btn btn-primary" disabled={!form.term.trim() || !form.definition.trim()} onClick={save}>{form.id ? 'Save' : 'Create'}</button></>}>
          <div className="grid gap-3">
            <label className="grid gap-1 text-sm">Category
              <select value={form.category} onChange={e => setForm({...form, category: e.target.value})}>
                {Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            <label className="grid gap-1 text-sm">{hint.term}
              <input value={form.term} maxLength={120} placeholder={hint.termHelp} onChange={e => setForm({...form, term: e.target.value})} />
            </label>
            <label className="grid gap-1 text-sm">Definition
              <textarea rows={5} maxLength={2000} value={form.definition} placeholder={hint.definition} onChange={e => setForm({...form, definition: e.target.value})} />
            </label>
            <div className="grid gap-1 text-sm">
              <div className="flex items-center">Examples <span className="muted text-xs ml-2">Concrete usages help the agent recognise it.</span>
                <button type="button" className="btn btn-ghost btn-xs ml-auto" disabled={form.examples.length >= 10} onClick={() => setForm({...form, examples: [...form.examples, '']})}><Plus size={12} /> Add example</button>
              </div>
              {form.examples.map((ex, n) => (
                <div key={n} className="flex gap-1">
                  <input style={{flex: 1}} value={ex} maxLength={300} aria-label={`Example ${n + 1}`} onChange={e => setForm({...form, examples: form.examples.map((x, k) => (k === n ? e.target.value : x))})} />
                  <button type="button" className="btn btn-ghost btn-xs" aria-label="Remove example" onClick={() => setForm({...form, examples: form.examples.filter((_, k) => k !== n)})}><Trash2 size={12} /></button>
                </div>
              ))}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="grid gap-1 text-sm">Platform scope
                <select value={form.platformScope} onChange={e => setForm({...form, platformScope: e.target.value})}>
                  <option value="any">Any</option><option value="web">Web</option><option value="android">Android</option><option value="ios">iOS</option>
                </select>
              </label>
              <label className="grid gap-1 text-sm">Environment scope
                <select value={form.environmentScope} onChange={e => setForm({...form, environmentScope: e.target.value})}>
                  <option value="any">Any</option>{environments.map(n => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
            </div>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.enabled} onChange={e => setForm({...form, enabled: e.target.checked})} /> Use in sessions</label>
            {error && <div className="alert alert-error" role="alert">{error}</div>}
          </div>
        </Modal>
      )}
    </div>
  );
}

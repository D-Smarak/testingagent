import React, {useEffect, useRef, useState} from 'react';
import {KeyRound, Plus, Trash2, X} from 'lucide-react';
import {Modal} from '../components.tsx';
import {ago} from '../api.ts';

/**
 * Secrets for a session (password, API key, token). The value is POSTed straight to the coordinator (stored in OpenBao,
 * never in Postgres) and cleared from React state right after; only name, type and id stay in the browser.
 */
type Api = (url: string, body?: unknown, method?: string) => Promise<any>;
export type SecretMeta = {id: string; name: string; kind: string; scope: string; created_at?: string; last_used_at?: string | null};
export type AttachMenuItem = {id: string; label: string; hint?: string; icon: React.ReactNode; onSelect: () => void};

const KINDS: [string, string][] = [['password', 'Password'], ['api-key', 'API key'], ['token', 'Token'], ['otp', 'OTP code'], ['other', 'Other']];
export const kindLabel = (k: string) => KINDS.find(x => x[0] === k)?.[1] ?? k;

/** Small "+" button with a menu. New attachment types are added to the items array by the caller. */
export function AttachMenu({items}: {items: AttachMenuItem[]}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  return (
    <div ref={ref} style={{position: 'relative'}}>
      <button type="button" className="btn btn-secondary btn-icon btn-sm" aria-label="Add to this session" aria-haspopup="menu" aria-expanded={open} title="Add to this session" onClick={() => setOpen(o => !o)}><Plus size={15} /></button>
      {open && (
        <div role="menu" className="card" style={{position: 'absolute', bottom: '100%', left: 0, marginBottom: 6, padding: 4, minWidth: 200, zIndex: 20}}>
          {items.map(i => (
            <button key={i.id} type="button" role="menuitem" title={i.hint} className="btn btn-ghost btn-sm" style={{width: '100%', justifyContent: 'flex-start'}}
              onClick={() => { setOpen(false); i.onSelect(); }}>{i.icon}{i.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}

export function SecretChips({secrets, onRemove}: {secrets: SecretMeta[]; onRemove: (id: string) => void}) {
  if (!secrets.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-2" aria-label="Attached secrets">
      {secrets.map(s => (
        <span key={s.id} className="chip" title={`${kindLabel(s.kind)}${s.scope === 'session' ? ' · deleted when the session finishes' : ' · saved to project'}`} style={{display: 'inline-flex', alignItems: 'center', gap: 4}}>
          <KeyRound size={12} aria-hidden />{s.name}
          <button type="button" aria-label={`Remove secret ${s.name}`} className="btn-ghost" style={{border: 0, background: 'none', padding: 0, cursor: 'pointer', display: 'inline-flex'}} onClick={() => onRemove(s.id)}><X size={12} /></button>
        </span>
      ))}
    </div>
  );
}

export function SecretModal({open, onClose, projectName, api, attachedIds, onAttach}: {open: boolean; onClose: () => void; projectName: string; api: Api; attachedIds: string[]; onAttach: (s: SecretMeta) => void}) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState('password');
  const [scope, setScope] = useState<'session' | 'project'>('session');
  const valueRef = useRef<HTMLInputElement>(null); // uncontrolled: the value never enters React state
  const [saved, setSaved] = useState<SecretMeta[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setError('');
    api(`/projects/${encodeURIComponent(projectName)}/session-secrets`).then(rows => setSaved((Array.isArray(rows) ? rows : []).filter((r: SecretMeta) => r.scope === 'project'))).catch(() => setSaved([]));
  }, [open, projectName]);

  async function save() {
    const value = valueRef.current?.value ?? '';
    if (!name.trim()) return setError('Give the secret a name, e.g. "Login password".');
    if (!value) return setError('Enter the value.');
    setBusy(true);
    setError('');
    try {
      const meta = await api(`/projects/${encodeURIComponent(projectName)}/session-secrets`, {name: name.trim(), kind, value, scope});
      if (valueRef.current) valueRef.current.value = '';
      setName('');
      onAttach(meta);
      onClose();
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  }
  const close = () => { if (valueRef.current) valueRef.current.value = ''; onClose(); };
  const available = saved.filter(s => !attachedIds.includes(s.id));

  return (
    <Modal open={open} onClose={close} title="Add a secret" subtitle="TestingAgent types it into the app for you. The AI model only sees its name, never the value." width={480}
      footer={<><button type="button" className="btn btn-secondary" onClick={close}>Cancel</button><button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : 'Attach secret'}</button></>}>
      <form className="stack" autoComplete="off" onSubmit={e => { e.preventDefault(); void save(); }}>
        <label className="field">Name
          <input value={name} maxLength={60} onChange={e => setName(e.target.value)} placeholder="Login password" autoComplete="off" />
        </label>
        <label className="field">Type
          <select value={kind} onChange={e => setKind(e.target.value)}>{KINDS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>
        </label>
        <label className="field">Value
          <input ref={valueRef} type="password" autoComplete="off" maxLength={4096} spellCheck={false} />
        </label>
        <fieldset style={{border: 0, padding: 0, margin: 0}}>
          <label className="flex items-center gap-2 text-sm"><input type="radio" name="scope" checked={scope === 'session'} onChange={() => setScope('session')} />Only for this session (deleted when it finishes)</label>
          <label className="flex items-center gap-2 text-sm"><input type="radio" name="scope" checked={scope === 'project'} onChange={() => setScope('project')} />Save to project for reuse</label>
        </fieldset>
        {error && <div className="alert alert-error" role="alert">{error}</div>}
      </form>
      {available.length > 0 && (
        <div className="stack-sm" style={{marginTop: 16}}>
          <div className="muted text-sm">Saved project secrets</div>
          {available.map(s => (
            <button key={s.id} type="button" className="btn btn-secondary btn-sm" style={{justifyContent: 'flex-start'}} onClick={() => { onAttach(s); onClose(); }}>
              <KeyRound size={13} />{s.name}<span className="muted"> · {kindLabel(s.kind)}</span>
            </button>
          ))}
        </div>
      )}
    </Modal>
  );
}

/** Settings card: project secrets (names only; there is deliberately no reveal). */
export function SavedSecretsCard({projectName, api}: {projectName: string; api: Api}) {
  const [rows, setRows] = useState<SecretMeta[] | null>(null);
  const [error, setError] = useState('');
  const load = () => api(`/projects/${encodeURIComponent(projectName)}/session-secrets`).then(r => setRows((Array.isArray(r) ? r : []).filter((s: SecretMeta) => s.scope === 'project'))).catch(e => { setRows([]); setError(e.message); });
  useEffect(() => { if (projectName) void load(); }, [projectName]);
  const remove = (s: SecretMeta) => {
    if (!window.confirm(`Delete secret "${s.name}"? This cannot be undone.`)) return;
    api(`/projects/${encodeURIComponent(projectName)}/session-secrets/${s.id}`, undefined, 'DELETE').then(load).catch(e => setError(e.message));
  };
  return (
    <div className="card">
      <div className="card-header"><div><h2>Saved secrets</h2><p className="small-copy muted">Passwords and API keys saved for {projectName || 'this project'}. Values are stored encrypted in OpenBao and can never be shown again.</p></div></div>
      <div className="card-body stack">
        {error && <div className="alert alert-error" role="alert">{error}</div>}
        {rows && !rows.length && <span className="muted text-sm">No saved secrets. Add one from the New session page (+ then Secret, "Save to project for reuse").</span>}
        {!!rows?.length && (
          <table className="table"><thead><tr><th>Name</th><th>Type</th><th>Created</th><th>Last used</th><th /></tr></thead><tbody>
            {rows.map(s => (
              <tr key={s.id}><td>{s.name}</td><td>{kindLabel(s.kind)}</td><td>{s.created_at ? ago(s.created_at) : '—'}</td><td>{s.last_used_at ? ago(s.last_used_at) : 'never'}</td>
                <td><button type="button" className="btn btn-secondary btn-sm" aria-label={`Delete secret ${s.name}`} onClick={() => remove(s)}><Trash2 size={13} /> Delete</button></td></tr>
            ))}
          </tbody></table>
        )}
      </div>
    </div>
  );
}

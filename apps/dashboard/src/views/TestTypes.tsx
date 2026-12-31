import React, {useEffect, useState} from 'react';
import {TEST_TYPE_GROUPS, type TestTypeState, type TestTypeStatus} from '../../../../packages/contracts/src/test-types.ts';
import {ago} from '../api.ts';

/** The standard QA test types and whether each one really works, computed by the coordinator from job results. */
type Api = (url: string, body?: unknown, method?: string) => Promise<any>;
const STATES: Record<TestTypeState, {label: string; tone: string}> = {
  working: {label: 'Working', tone: 'fr-pill-ok'}, partial: {label: 'Partial', tone: 'fr-pill-warn'},
  missing: {label: 'Missing', tone: 'fr-pill-bad'}, 'not-applicable': {label: 'Not applicable', tone: ''},
};
const PROOFS = [['planted', 'Finds a planted defect'], ['clean', 'Silent on the clean version'], ['target', 'Ran on a real target']] as const;

export function TestTypes({api, openRun}: {api: Api; openRun?: (id: string) => void}) {
  const [types, setTypes] = useState<TestTypeStatus[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { api('/test-types').then(setTypes).catch(e => setError(e.message)); }, []);
  if (!types) return <div className="card"><div className="card-body muted" role={error ? 'alert' : 'status'}>{error || 'Loading test types…'}</div></div>;
  const run = (id: string, label: string) => openRun ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => openRun(id)}>{label}</button> : null;
  return (
    <div className="card">
      <div className="card-header">
        <div>
          <h2>Test types</h2>
          <p className="small-copy muted">A type is working only when its jobs found a planted defect, stayed silent on the clean version, and ran on a real target with every finding looked at.</p>
        </div>
      </div>
      <div className="card-body stack-sm">
        <div className="small-copy" role="status">
          {(Object.keys(STATES) as TestTypeState[]).map(s => <span key={s} className={`fr-pill ${STATES[s].tone}`} style={{marginRight: 6}}>{STATES[s].label} {types.filter(t => t.state === s).length}</span>)}
        </div>
        <div style={{overflowX: 'auto'}}>
          <table className="data-table">
            <thead><tr><th>No.</th><th>Test type</th><th>State</th><th>Proof</th><th>Last run</th></tr></thead>
            {(Object.keys(TEST_TYPE_GROUPS) as (keyof typeof TEST_TYPE_GROUPS)[]).map(group => (
              <tbody key={group}>
                <tr><th colSpan={5} scope="rowgroup" style={{textAlign: 'left'}}>{TEST_TYPE_GROUPS[group]}</th></tr>
                {types.filter(t => t.group === group).map(t => (
                  <tr key={t.id}>
                    <td className="tabular">{t.id}</td>
                    <td style={{maxWidth: 380}}><strong>{t.name}</strong>{t.engine && <span className="muted text-sm"> · {t.engine}</span>}{t.gap && <div className="muted text-sm">{t.gap}</div>}</td>
                    <td><span className={`fr-pill ${STATES[t.state].tone}`} style={{whiteSpace: 'nowrap'}}>{STATES[t.state].label}</span></td>
                    <td className="text-sm">{t.engine && PROOFS.map(([p, label]) => <div key={p}>{t.proofs[p].ok ? '✓' : '–'} {label}: <span className="muted">{t.proofs[p].reason}</span> {t.proofs[p].jobId && run(t.proofs[p].jobId!, 'Open run')}</div>)}</td>
                    <td className="muted text-sm">{t.lastRun ? <>{t.lastRun.status} on {t.lastRun.project}, {ago(t.lastRun.at)} {run(t.lastRun.jobId, 'Open run')}</> : 'Never'}</td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      </div>
    </div>
  );
}

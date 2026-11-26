import React, {useState} from 'react';
import {ago, parseDeviceInfo} from '../api.ts';
import {Badge, CopyButton, EmptyState, Modal, StatCard} from '../components.tsx';
import {IconPhone, IconShield} from '../icons.tsx';

export function Devices({
  data,
  action,
  api,
}: {
  data: any;
  action: (fn: () => Promise<any>) => Promise<void> | void;
  api: (u: string, b?: unknown) => Promise<any>;
}) {
  const [revokeTarget, setRevokeTarget] = useState<any>(null);
  const [showRevoked, setShowRevoked] = useState(false);

  const devices: any[] = Array.isArray(data.devices) ? data.devices : [];
  const workers: any[] = Array.isArray(data.workers) ? data.workers : [];

  const parsedDevices = devices.map(d => ({raw: d, info: parseDeviceInfo(d)}));
  const connectedCount = parsedDevices.filter(d => d.info.connected).length;
  const physicalCount = parsedDevices.filter(d => !d.info.isEmulator).length;
  const activeWorkers = workers.filter(w => !w.revoked);
  const revokedWorkers = workers.filter(w => w.revoked);

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <h1>Devices and workers</h1>
          <p className="page-subtitle">
            Connected Android phones, local emulators, approved app grants, and host test workers.
          </p>
        </div>
      </div>

      <div className="stat-grid">
        <StatCard label="Connected Devices" value={connectedCount} meta={`of ${devices.length} known`} tone={connectedCount > 0 ? 'ok' : 'warn'} />
        <StatCard label="Physical Phones" value={physicalCount} meta="Primary QA hardware" />
        <StatCard label="Active Workers" value={activeWorkers.length} meta={`${revokedWorkers.length} revoked`} tone={activeWorkers.length > 0 ? 'ok' : 'bad'} />
      </div>

      <div className="stack">
        <div className="row-between">
          <h2>Android Devices</h2>
          <span className="small-copy muted">Only explicitly granted dev/staging packages can be touched.</span>
        </div>
        {!parsedDevices.length ? (
          <EmptyState
            icon={<IconPhone size={24} />}
            title="No Android devices seen yet"
            body="Connect a USB-authorized phone or start a local ta-* emulator to run mobile tests."
          />
        ) : (
          <div className="grid-2">
            {parsedDevices.map(({raw: d, info}) => {
              const grants: string[] = Array.isArray(d.grants) ? d.grants : [];
              return (
                <div key={d.id} className="card">
                  <div className="card-body stack-sm">
                    <div className="row-between">
                      <div className="row-gap">
                        <IconPhone size={18} />
                        <div>
                          <h3 style={{lineHeight: 1.2}}>{info.title}</h3>
                          <div className="row-gap" style={{marginTop: 2}}>
                            <code className="mono">{info.serial}</code>
                            <CopyButton text={info.serial} label="Copy serial" size="xs" variant="ghost" />
                          </div>
                        </div>
                      </div>
                      <Badge value={info.connected ? 'connected' : 'disconnected'} label={info.connected ? 'Connected' : 'Offline'} />
                    </div>

                    <div className="row-gap small-copy muted">
                      <span className="chip">{info.isEmulator ? 'Local Emulator' : 'Physical Phone'}</span>
                      <span>Last seen {ago(d.last_seen)}</span>
                    </div>

                    <div>
                      <div className="eyebrow" style={{marginBottom: 4}}>Allowed Packages ({grants.length})</div>
                      {grants.length ? (
                        <div className="row-gap">
                          {grants.map(pkg => (
                            <span key={pkg} className="chip chip-ok mono">
                              <IconShield size={12} /> {pkg}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="small-copy muted">No app granted yet — grant with <code>testingagent device grant {info.serial} --package ...</code></span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="stack">
        <div className="row-between">
          <h2>Test Workers</h2>
          {revokedWorkers.length > 0 && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowRevoked(v => !v)}>
              {showRevoked ? 'Hide revoked' : `Show ${revokedWorkers.length} revoked worker(s)`}
            </button>
          )}
        </div>
        {!activeWorkers.length && !showRevoked ? (
          <EmptyState title="No active workers connected" body="Start the local worker with bin/testingagent up." />
        ) : (
          <div className="list-stack">
            {[...activeWorkers, ...(showRevoked ? revokedWorkers : [])].map((w: any) => {
              const lanes: string[] = Array.isArray(w.capabilities?.lanes) ? w.capabilities.lanes : [];
              const engines: string[] = Array.isArray(w.capabilities?.engines) ? w.capabilities.engines : [];
              return (
                <div className="list-row" key={w.id}>
                  <div className="min-w-0 stack-sm" style={{gap: 4}}>
                    <div className="row-gap">
                      <strong>{w.name}</strong>
                      <Badge value={w.revoked ? 'rejected' : 'connected'} label={w.revoked ? 'Revoked' : 'Online'} />
                      {w.capabilities?.platform && <span className="chip">{w.capabilities.platform}/{w.capabilities.architecture}</span>}
                    </div>
                    <div className="small-copy muted">
                      {lanes.length > 0 ? `Lanes: ${lanes.join(' + ')} · ` : ''}
                      {engines.length} engine(s) · Last heartbeat {ago(w.last_seen)}
                    </div>
                  </div>
                  {!w.revoked && (
                    <button type="button" className="btn btn-danger-soft btn-sm" onClick={() => setRevokeTarget(w)}>
                      Revoke
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Modal
        open={Boolean(revokeTarget)}
        title="Revoke worker credential?"
        subtitle={revokeTarget ? `Worker "${revokeTarget.name}" will immediately lose access to lease jobs.` : undefined}
        onClose={() => setRevokeTarget(null)}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setRevokeTarget(null)}>Cancel</button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => {
                const target = revokeTarget;
                setRevokeTarget(null);
                void action(() => api('/workers/' + target.id + '/revoke', {}));
              }}
            >
              Revoke worker
            </button>
          </>
        }
      >
        <p className="small-copy">
          Revoking a worker prevents it from picking up new tests until it is re-enrolled. Active jobs on this worker will be released after their lease expires.
        </p>
      </Modal>
    </div>
  );
}

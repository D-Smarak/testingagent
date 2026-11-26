import React, {useCallback, useEffect, useRef, useState} from 'react';
import {FileUp, CheckCircle2, XCircle, Loader2} from 'lucide-react';
import {Modal} from '../components.tsx';
import {api, fmtBytes} from '../api.ts';

const MAX_BYTES = 1.5 * 1024 ** 3;
type Phase = 'idle' | 'uploading' | 'verifying' | 'ready' | 'rejected' | 'error';

/**
 * Upload an Android build made elsewhere (Mac mini, CI, a teammate). The bytes stream to the coordinator with XHR so
 * progress and Cancel work; the worker then verifies the package and that the build points at the local test stack.
 * Auth is the same-origin session cookie, exactly like `api()`.
 */
export function UploadBuildModal({open, projectName, environment = 'local', onClose, onReady}: {open: boolean; projectName: string; environment?: string; onClose: () => void; onReady: () => void}) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [file, setFile] = useState<File | null>(null);
  const [percent, setPercent] = useState(0);
  const [message, setMessage] = useState('');
  const [over, setOver] = useState(false);
  const xhr = useRef<XMLHttpRequest | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; window.clearTimeout(timer.current); xhr.current?.abort(); }; }, []);
  useEffect(() => { if (open) { setPhase('idle'); setFile(null); setPercent(0); setMessage(''); } }, [open]);

  const poll = useCallback((uploadId: string) => {
    api(`/projects/${encodeURIComponent(projectName)}/builds/uploads/${uploadId}`).then(s => {
      if (!alive.current) return;
      if (s.status === 'ready') { setPhase('ready'); setMessage(`${s.packageName ?? 'Build'}${s.versionName ? ' v' + s.versionName : ''} is ready to use.`); onReady(); }
      else if (s.status === 'rejected') { setPhase('rejected'); setMessage(s.reason || 'This build was rejected.'); }
      else timer.current = window.setTimeout(() => poll(uploadId), 1500);
    }).catch(e => { if (alive.current) { setPhase('error'); setMessage(String(e?.message ?? e)); } });
  }, [projectName, onReady]);

  const start = (f: File) => {
    if (!/\.apk$/i.test(f.name)) { setPhase('error'); setMessage('Only .apk files are supported.'); return; }
    if (f.size > MAX_BYTES) { setPhase('error'); setMessage('That file is larger than 1.5 GB.'); return; }
    setFile(f); setPercent(0); setPhase('uploading'); setMessage('');
    const req = new XMLHttpRequest();
    xhr.current = req;
    req.open('POST', `/api/v1/projects/${encodeURIComponent(projectName)}/builds/upload?` + new URLSearchParams({fileName: f.name, environment}));
    req.setRequestHeader('Content-Type', 'application/octet-stream');
    req.upload.onprogress = e => { if (e.lengthComputable) setPercent(Math.round((e.loaded / e.total) * 100)); };
    req.onload = () => {
      let body: any = {};
      try { body = JSON.parse(req.responseText); } catch { /* not JSON */ }
      if (req.status >= 200 && req.status < 300 && body.uploadId) { setPhase('verifying'); setMessage('Checking the package and the test-stack address…'); poll(body.uploadId); }
      else { setPhase('error'); setMessage(body.error || `Upload failed (${req.status}).`); }
    };
    req.onerror = () => { setPhase('error'); setMessage('The upload was interrupted. Check the connection and try again.'); };
    req.onabort = () => { setPhase('idle'); setFile(null); setMessage('Upload cancelled.'); };
    req.send(f);
  };

  const busy = phase === 'uploading';
  return (
    <Modal open={open} title="Upload build" subtitle="Bring an Android build made elsewhere. It is checked before any test can use it." onClose={() => { if (!busy) onClose(); }}
      footer={busy ? <button type="button" className="btn btn-secondary" onClick={() => xhr.current?.abort()}>Cancel upload</button>
        : <button type="button" className="btn btn-secondary" onClick={onClose}>{phase === 'ready' ? 'Done' : 'Close'}</button>}>
      {(phase === 'idle' || phase === 'error') && (
        <div className={'drop-zone' + (over ? ' drop-zone-over' : '')} role="button" tabIndex={0}
          onClick={() => input.current?.click()} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') input.current?.click(); }}
          onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
          onDrop={e => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files?.[0]; if (f) start(f); }}>
          <FileUp size={22} aria-hidden />
          <strong>Drop a build here or choose a file</strong>
          <span className="muted small-copy">.apk, dev or staging, up to 1.5 GB, must point at the local test stack</span>
          <input ref={input} type="file" accept=".apk,application/vnd.android.package-archive" hidden onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) start(f); }} />
        </div>
      )}
      {file && phase !== 'idle' && phase !== 'error' && <div className="small-copy" style={{marginBottom: 8}}><strong>{file.name}</strong> <span className="muted">· {fmtBytes(file.size)}</span></div>}
      {phase === 'uploading' && (
        <div>
          <div className="upload-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><div style={{width: percent + '%'}} /></div>
          <div className="muted small-copy" style={{marginTop: 6}}>Uploading… {percent}%</div>
        </div>
      )}
      {phase === 'verifying' && <div className="flex items-center gap-2 small-copy"><Loader2 size={15} className="spin" aria-hidden /> {message}</div>}
      {phase === 'ready' && <div className="flex items-center gap-2 small-copy"><CheckCircle2 size={16} aria-hidden /> {message}</div>}
      {(phase === 'rejected' || phase === 'error') && message && <div className="alert alert-error" role="alert" style={{marginTop: phase === 'error' ? 10 : 0}}><XCircle size={14} aria-hidden /> {message}</div>}
      {phase === 'idle' && message && <div className="muted small-copy" style={{marginTop: 8}}>{message}</div>}
    </Modal>
  );
}

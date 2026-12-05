import fs from 'node:fs';
import path from 'node:path';
import {api, state, upload} from './runtime.ts';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function entries(dir: string) {
  try { return fs.readdirSync(dir, {withFileTypes: true}); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** Worker metadata lives at job or job/attempt depth. Staged checkouts are target inputs. */
export function pendingManifests(spool: string) {
  const manifests: string[] = [];
  for (const job of entries(spool).filter(e => e.isDirectory() && uuid.test(e.name))) {
    const jobDir = path.join(spool, job.name);
    for (const entry of entries(jobDir)) {
      if (entry.isFile() && entry.name === 'pending.json') manifests.push(path.join(jobDir, entry.name));
      if (entry.isDirectory() && uuid.test(entry.name)) {
        const attemptDir = path.join(jobDir, entry.name);
        if (entries(attemptDir).some(e => e.isFile() && e.name === 'pending.json'))
          manifests.push(path.join(attemptDir, 'pending.json'));
      }
    }
  }
  return manifests;
}

/** Retry pending evidence uploads (original attempts keep their own directories) and finalize verified results. */
export async function flushSpool() {
  const spool = path.join(state, 'spool');
  for (const manifest of pendingManifests(spool)) {
    try {
      const data = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      const remaining = [];
      for (const item of data.evidence) {
        try {
          await upload(data.job, item);
        } catch {
          remaining.push(item);
        }
      }
      if (remaining.length) fs.writeFileSync(manifest, JSON.stringify({...data, evidence: remaining}, null, 2));
      else {
        if (data.finalize) {
          // Finalization can transfer an artifact to its source job. After a restart, retry only the finalization.
          if (data.evidence.length) {
            const checkpoint = manifest + '.next';
            fs.writeFileSync(checkpoint, JSON.stringify({...data, evidence: []}), {mode: 0o600});
            fs.renameSync(checkpoint, manifest);
          }
          await api('/api/v1/worker/finalize-evidence', {jobId: data.job.id, fence: data.job.fence});
        }
        fs.unlinkSync(manifest);
      }
    } catch {}
  }
}

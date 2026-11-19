import fs from 'node:fs';
import path from 'node:path';
import {api, state, upload} from './runtime.ts';

/** Retry pending evidence uploads (original attempts keep their own directories) and finalize verified results. */
export async function flushSpool() {
  const spool = path.join(state, 'spool');
  if (!fs.existsSync(spool)) return;
  const manifests: string[] = [];
  const find = (p: string) => {
    for (const e of fs.readdirSync(p, {withFileTypes: true})) {
      const f = path.join(p, e.name);
      if (e.isDirectory()) find(f);
      else if (e.name === 'pending.json') manifests.push(f);
    }
  };
  find(spool);
  for (const manifest of manifests) {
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
        if (data.finalize) await api('/api/v1/worker/finalize-evidence', {jobId: data.job.id, fence: data.job.fence});
        fs.unlinkSync(manifest);
      }
    } catch {}
  }
}

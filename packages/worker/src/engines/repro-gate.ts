import path from 'node:path';
import fs from 'node:fs';
import {z} from 'zod';
import {reproCandidateSchema, type Assertion, type EngineResult} from '../../../contracts/src/index.ts';
import {api, evidence, evidenceDir} from '../runtime.ts';
import {webCleanRoomReproduce} from './web/reproducer-gate.ts';
import {mobileCleanRoomReproduce} from './flutter/reproducer-gate.ts';
import type {EngineContext} from './types.ts';

/**
 * M9 `repro-gate` / `repro-gate-mobile`: run the Clean-Room Reproducer Gate over exploration candidates. Reproduced
 * candidates become failed assertions (→ normal incident pipeline, Triage/Confirmed); unreproduced ones are written to
 * `flake_telemetry` as `unreproducible` with their trace. The gate never passes a candidate on a model's word.
 */
const inputSchema = z.object({candidates: z.array(reproCandidateSchema).min(1).max(40), attempts: z.number().int().min(1).max(3).default(2),
  resourceLeases: z.array(z.unknown()).optional()}).passthrough();

const surfaceOf = (s: string) => (s === 'mobile' ? 'flutter' : s === 'api' ? 'api' : 'web') as Assertion['probe']['surface'];
const cls = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'defect';

export async function reproGate(job: any, signal?: AbortSignal, _ctx?: EngineContext): Promise<EngineResult> {
  const input = inputSchema.parse(job.input ?? {});
  const dir = evidenceDir(job.id);
  const mobile = job.engine === 'repro-gate-mobile';
  const verdicts: any[] = [];
  const assertions: Assertion[] = [];
  for (const c of input.candidates) {
    if (mobile !== (c.surface === 'mobile')) {
      verdicts.push({candidateId: c.id, reproduced: false, skipped: true, reason: `${c.surface} candidate on ${job.engine}`});
      continue;
    }
    const v = mobile ? await mobileCleanRoomReproduce(job, c, {attempts: input.attempts, signal}) : await webCleanRoomReproduce(job, c, {attempts: input.attempts, dir, signal});
    verdicts.push({...v, defectClass: c.defectClass, probeKey: c.probeKey});
    const probe = {surface: surfaceOf(c.surface), location: (c.route ?? c.probeKey).slice(0, 300), deviceProfile: 'any', defectClass: cls(c.defectClass)};
    if (v.reproduced) assertions.push({probe, status: 'failed', severity: 'P2', title: `Reproduced in clean room: ${c.summary}`.slice(0, 240), signature: JSON.stringify(c.signal)});
    else {
      await api('/api/v1/worker/flake', {jobId: job.id, fence: job.fence, surface: c.surface, ...(c.route ? {route: c.route} : {}), classification: 'unreproducible',
        fingerprint: (c.probeKey + ':' + c.defectClass).slice(0, 200), summary: `Not reproduced in clean room: ${c.summary}`.slice(0, 1000),
        evidence: {candidate: {...c, replayYaml: c.replayYaml ? `[${c.replayYaml.length} chars]` : undefined}, verdict: v}}, undefined, undefined, {timeoutMs: 10_000}).catch(() => undefined);
    }
  }
  const file = path.join(dir, 'repro-gate.json');
  fs.writeFileSync(file, JSON.stringify({engine: job.engine, verdicts}, null, 2));
  const confirmed = verdicts.filter(v => v.reproduced).length, rejected = verdicts.filter(v => !v.reproduced && !v.skipped).length;
  return {status: confirmed ? 'failed' : 'passed', summary: `Clean-room gate: ${confirmed} confirmed, ${rejected} unreproducible of ${input.candidates.length} candidate(s)`,
    evidence: [await evidence(file)], assertions, details: {reproducerGate: true, confirmed, rejected, verdicts}} as EngineResult;
}

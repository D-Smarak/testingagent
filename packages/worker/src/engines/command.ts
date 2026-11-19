import type {EngineResult} from '../../../contracts/src/index.ts';
import {evidenceDir, logEvidence, underWorkspace} from '../runtime.ts';
import {independentChecks} from '../repair/checks.ts';
import type {EngineContext} from './types.ts';

export async function command(job: any, signal?: AbortSignal, _ctx: EngineContext = {}): Promise<EngineResult> {
  const dir = evidenceDir(job.id);
  if (!job.project.sourcePath || !job.project.testCommand?.length) throw Error('Registered source path and test command required');
  const cwd = underWorkspace(job.project.sourcePath);
  const result = await independentChecks(job.project, cwd, signal);
  return {status: result.code === 0 ? 'passed' : 'failed', summary: 'Registered project checks ' + (result.code === 0 ? 'passed' : 'failed'), evidence: [await logEvidence(dir, 'checks.log', result.stdout + '\n' + result.stderr)], exitCode: result.code};
}

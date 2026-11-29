import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {EngineResult} from '../../../contracts/src/index.ts';
import {evidence, evidenceDir, logEvidence} from '../runtime.ts';
import {runNodeChild, scriptTrust} from '../runners/process-runner.ts';
import type {EngineContext} from './types.ts';

const child = path.join(path.dirname(fileURLToPath(import.meta.url)), '../runners/playwright-child.mjs');

/** Phase 1 browser engine. Project checks now run in an isolated child process, never inside the worker. */
export async function browser(job: any, signal?: AbortSignal, ctx: EngineContext = {}): Promise<EngineResult> {
  const base = evidenceDir(job.id);
  const dir = job.captureTag ? path.join(base, job.captureTag) : base;
  fs.mkdirSync(dir, {recursive: true});
  const project = job.project;
  const baseUrl = job.input?.baseUrl || project.baseUrl;
  if (!baseUrl) throw Error('Project baseUrl required');
  const tag = (items: any[]) => items.map(i => ({...i, name: (job.captureTag ? job.captureTag + '-' : '') + i.name.replace(/[^a-zA-Z0-9._-]/g, '_')}));

  if (project.browserTest && scriptTrust(project.browserTest) === 'untrusted')
    return {
      status: 'blocked',
      summary: 'Browser check is outside reviewed TestingAgent paths; untrusted scripts require the container runner with a pinned Playwright image (not configured)',
      evidence: tag([await logEvidence(dir, 'runner-policy.txt', 'Untrusted browser script refused by the process runner: ' + path.basename(project.browserTest))]),
      details: {engine: 'playwright', runner: 'refused', trust: 'untrusted'},
    };

  ctx.guard?.assertValid();
  const specPath = path.join(dir, 'browser-spec.json');
  fs.writeFileSync(specPath, JSON.stringify({baseUrl, browserTest: project.browserTest, dir}));
  const r = await runNodeChild(child, [specPath], {jobDir: dir, timeoutMs: 120000, signal});
  const outcomeFile = path.join(dir, 'outcome.json');
  const outcome = fs.existsSync(outcomeFile) ? JSON.parse(fs.readFileSync(outcomeFile, 'utf8')) : {failure: `Browser runner exited with code ${r.code}: ${r.stderr.slice(-800)}`, consoleLog: []};
  // The child died while starting Chromium, before it navigated to the target: no check ran, so this is no verdict.
  const toolCrash = !fs.existsSync(outcomeFile) && !signal?.aborted && browserStartupFailed(r.stderr);

  const items: any[] = [];
  if (outcome.screenshot) items.push(await evidence(path.join(dir, 'screen.png')));
  else items.push(await logEvidence(dir, 'missing-screenshot.txt', String(outcome.screenshotError || 'Screenshot unavailable')));
  if (outcome.trace) items.push(await evidence(path.join(dir, 'trace.zip')));
  const videoDir = path.join(dir, 'video');
  for (const f of fs.existsSync(videoDir) ? fs.readdirSync(videoDir) : []) items.push(await evidence(path.join(videoDir, f), 'video/webm'));
  items.push(await logEvidence(dir, 'browser.log', outcome.consoleLog.join('\n')));
  if (r.stderr.trim()) items.push(await logEvidence(dir, 'runner.log', r.stderr));
  if (outcome.failure) items.push(await logEvidence(dir, 'failure.txt', String(outcome.failure)));
  return {
    status: toolCrash ? 'blocked' : outcome.failure ? 'failed' : 'passed',
    summary: toolCrash ? 'Browser runner could not start Chromium; no check ran: ' + String(outcome.failure).slice(0, 250)
      : outcome.failure ? 'Browser acceptance failed: ' + String(outcome.failure).slice(0, 250) : project.browserTest ? 'Browser acceptance passed' : 'Browser navigation smoke passed; no custom assertions configured',
    evidence: tag(items),
    details: {baseUrl, engine: 'playwright', runner: 'isolated-process', coverage: project.browserTest ? 'registered-assertions' : 'navigation-smoke', checkedAt: new Date().toISOString(),
      ...(toolCrash ? {errorClass: 'tool-crash' as const} : {})},
  };
}

/**
 * Did the browser child die in its pre-navigation setup (runners/playwright-child.mjs launches Chromium, creates the
 * context and page, all before `page.goto`)? Playwright prefixes those API errors with the method name. Only called
 * when the child wrote no outcome.json, i.e. the error escaped before the guarded check block.
 */
export function browserStartupFailed(stderr: string) {
  return /(?:^|\s)(?:browserType\.launch|browser\.newContext|browserContext\.newPage):/m.test(stderr);
}

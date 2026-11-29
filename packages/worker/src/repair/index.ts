import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {devicePackage, isSubscriptionModel, SUBSCRIPTION_PROBE_MAX_AGE_DAYS, subscriptionAllowedForClass, type EngineResult} from '../../../contracts/src/index.ts';
import {root, state} from '../config.ts';
import {run, env, api, evidence, evidenceDir, logEvidence, credentials, underWorkspace} from '../runtime.ts';
import {DeviceBroker} from '../android/broker.ts';
import {deviceReady} from '../android/adb.ts';
import {assertPackage} from '../android/policy.ts';
import {containerEngine, volume} from '../platform/container.ts';
import {isOwnProcess, processCwd} from '../platform/process.ts';
import {pinnedImage, runInContainer} from '../runners/container-runner.ts';
import {browser} from '../engines/playwright.ts';
import {maestro} from '../engines/maestro.ts';
import type {EngineContext} from '../engines/types.ts';
import {independentChecks} from './checks.ts';
import {allowedFile} from './paths.ts';
import {runPi} from './pi.ts';
import {UNTRUSTED_RULE, untrustedSnippet} from '../shared/untrusted.ts';
import {guardDiff} from './diff-guard.ts';
import {captureCorrelatedLogs} from '../shared/logs.ts';
import {codexIndependentReview, jobModelAccess, subscriptionAdmitted, type ModelAccess} from './codex-review.ts';

export {allowedFile} from './paths.ts';
export {independentChecks} from './checks.ts';
export {runPi} from './pi.ts';

async function freePort() {
  const s = net.createServer();
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => s.close(() => resolve()));
  return port;
}
async function waitHttp(url: string) {
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(url, {signal: AbortSignal.timeout(1000)})).ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 250));
  }
  throw Error('Preview did not become healthy');
}
const jobImage = () => pinnedImage('job') || pinnedImage('node')!;

/**
 * Bounded source repair: reproduce with independent checks, let Pi edit only writable paths in an
 * isolated worktree, rebuild, re-run independent checks and a rebuilt-artifact check, obtain a
 * structured model verdict, preserve a verified branch, and integrate only when policy allows.
 */
export async function repair(job: any, signal?: AbortSignal, ctx: EngineContext = {}): Promise<EngineResult> {
  const dir = evidenceDir(job.id), items: any[] = [];
  const project = job.project;
  if (!project.sourcePath || !project.writablePaths?.length) throw Error('Registered source path and writable paths required for repair');
  if (project.repairPolicy === 'report') throw Error('Project is report-only');
  const source = underWorkspace(project.sourcePath);
  const baseline = await run('git', ['rev-parse', 'HEAD'], {cwd: source});
  if (baseline.code !== 0) throw Error('Registered source is not a Git repository');
  const revision = baseline.stdout.trim();
  const tree = path.join(state, 'worktrees', job.id);
  fs.mkdirSync(path.dirname(tree), {recursive: true});
  const branch = 'testingagent/' + job.id;
  const create = await run('git', ['worktree', 'add', '-b', branch, tree, revision], {cwd: source});
  if (create.code !== 0) throw Error(create.stderr);
  const tracked = await run('git', ['ls-files'], {cwd: tree});
  const allowed = tracked.stdout.trim().split('\n').filter(f => project.writablePaths.some((p: string) => f === p || f.startsWith(p.replace(/\/$/, '') + '/')));
  if (!allowed.length) throw Error('No tracked files match the allowed paths');

  const before = await independentChecks(project, tree, signal);
  items.push(await logEvidence(dir, 'before-checks.log', before.stdout + '\n' + before.stderr));
  if (before.code === 0) return {status: 'blocked', summary: 'Original independent check did not reproduce a failure; source left unchanged', evidence: items, details: {branch, worktree: tree}};

  const scoped = await api(`/api/v1/jobs/${job.id}/model-token`, {}, job);
  const modelConfig = await fetch(credentials().server + '/model/v1/models', {headers: {Authorization: 'Bearer ' + scoped.token}});
  if (!modelConfig.ok) throw Error('Metered model transport unavailable');
  const roles = job.modelRoles || JSON.parse(fs.readFileSync(path.join(state, 'model-roles.json'), 'utf8'));
  // A subscription reviewer this job may not use (Class 1 refusal) or without a valid live probe can never accept a
  // patch: stop before the Pi run, not after it. The review itself still applies the same checks (codex-review.ts).
  const access = jobModelAccess(job);
  const reviewerBlocked = reviewerUnavailable(roles.verification, access);
  if (reviewerBlocked) return {status: 'blocked', summary: reviewerBlocked.reason, evidence: items,
    details: {branch, worktree: tree, reviewModel: roles.verification, ...(reviewerBlocked.code ? {policyBlocked: true, code: reviewerBlocked.code} : {})}};
  const lessons = await api('/api/v1/worker/lessons/' + job.project_id);
  const requirement = project.requirements || 'Satisfy the registered independent checks while preserving existing intended behavior.';
  // Check output and stored lessons come from the target and earlier runs: data inside an explicit taint boundary.
  const prompt = `Investigate and repair the source defect that caused these independently executed checks to fail.\nAllowed files: ${allowed.join(', ')}\nFailure output:\n${untrustedSnippet(before.stdout + '\n' + before.stderr, 'check-output', 12000)}\nAcceptance: ${requirement}\nVerified history:\n${untrustedSnippet(JSON.stringify(lessons), 'lessons', 4000)}\nRead the source first and make the smallest correct change. Do not edit acceptance tests. Finish with a concise explanation.`;
  ctx.guard?.assertValid();
  // Job-scoped read-only context for the MCP tools: backend log lines of the failing run and the incident history.
  const runId: string | undefined = job.incidentHistory?.[0]?.recentOccurrences?.[0]?.job_id;
  const logs = runId && job.environment ? await captureCorrelatedLogs(job.environment, runId, dir).catch(() => undefined) : undefined;
  items.push(await runPi(tree, project.writablePaths, prompt, roles.coding, scoped.token, job, signal, {logs, incidents: job.incidentHistory}));

  const diff = await run('git', ['diff', '--no-ext-diff', '--'], {cwd: tree});
  items.push(await logEvidence(dir, 'repair.patch', diff.stdout));
  if (!diff.stdout.trim()) return {status: 'failed', summary: 'Pi did not produce a source change', evidence: items, details: {branch, worktree: tree}};
  const changed = (await run('git', ['diff', '--name-only'], {cwd: tree})).stdout.trim().split('\n');
  for (const file of changed) allowedFile(tree, file, project.writablePaths);
  // Deterministic post-edit guard before anything is built or executed (tests/criteria/config/allowlists, new URLs/exec, size).
  const originals = new Map<string, string>();
  for (const file of changed) {
    const shown = await run('git', ['show', 'HEAD:' + file], {cwd: tree});
    if (shown.code === 0) originals.set(file, shown.stdout);
  }
  const criteria = [...(project.testCommand ?? []), ...(project.buildCommand ?? [])].filter((a: string) => /^[\w./-]+$/.test(a) && fs.existsSync(path.join(tree, a)) && !a.startsWith('-'));
  const guarded = guardDiff(diff.stdout, {original: f => originals.get(f), protectedPaths: criteria});
  items.push(await logEvidence(dir, 'diff-guard.json', JSON.stringify(guarded, null, 2)));
  if (!guarded.ok)
    return {status: 'blocked', summary: 'Diff guard rejected the model edit: ' + guarded.violations.map(v => `${v.rule} ${v.file}`).join('; ').slice(0, 300), evidence: items, details: {branch, worktree: tree, diffGuard: guarded}};

  if (project.buildCommand?.length && !project.packageName) {
    const build = await runInContainer({image: jobImage(), network: 'default', readOnly: false, tmpfsSize: '', pidsLimit: 256, memory: '768m', workdir: '/workspace', mounts: [{host: tree, target: '/workspace', mode: 'rw'}], command: project.buildCommand, timeoutMs: 300000, signal});
    items.push(await logEvidence(dir, 'build.log', build.stdout + '\n' + build.stderr));
    if (build.code !== 0) return {status: 'failed', summary: 'Declared project build failed', evidence: items, details: {branch, worktree: tree}};
  }
  const after = await independentChecks(project, tree, signal);
  items.push(await logEvidence(dir, 'after-checks.log', after.stdout + '\n' + after.stderr));
  if (after.code !== 0) return {status: 'failed', summary: 'Pi repair failed independent acceptance checks', evidence: items, details: {branch, worktree: tree}};

  if (project.packageName) {
    // Only the Phase 1 pilot has a source build path here; Flutter builds arrive in milestone A3.
    if (assertPackage(project.packageName) !== devicePackage) throw Error('Android source repair is limited to the Phase 1 pilot build');
    const broker = new DeviceBroker(job.device_id, devicePackage, ctx.guard, signal);
    await deviceReady(broker);
    const build = await run('python3', [path.join(root, 'scripts/build-android.py'), tree], {timeout: 120000, signal});
    items.push(await logEvidence(dir, 'android-build.log', build.stdout + '\n' + build.stderr));
    if (build.code !== 0) throw Error('Repaired Android source failed to build');
    const install = await broker.adb(['install', '-r', path.join(tree, 'build/pilot.apk')], {timeout: 60000});
    items.push(await logEvidence(dir, 'android-install.log', install.stdout + install.stderr));
    if (install.code !== 0) throw Error('Repaired APK install failed');
    const verified = await maestro({...job, captureTag: 'verified'}, signal, ctx);
    items.push(...verified.evidence);
    if (verified.status !== 'passed') return {status: 'failed', summary: 'Rebuilt Android APK failed device verification', evidence: items, details: {branch, worktree: tree}};
  } else if (project.startCommand?.length) {
    const port = await freePort();
    const [exe, ...args] = project.startCommand;
    const out = fs.openSync(path.join(dir, 'preview.log'), 'a');
    const previewName = 'testingagent-preview-' + job.id;
    const child = spawn(
      containerEngine(),
      ['run', '--rm', '--name', previewName, '--read-only', '--cap-drop=all', '--security-opt=no-new-privileges', '--pids-limit=128', '--memory=256m', '--tmpfs', '/tmp:rw,size=32m', '-p', `127.0.0.1:${port}:${port}`, '-e', `PORT=${port}`, '-e', 'HOST=0.0.0.0', '-v', volume(tree, '/workspace', 'ro'), '-w', '/workspace', jobImage(), exe, ...args.map((s: string) => s.replaceAll('${PORT}', String(port)))],
      {cwd: root, env: env(), detached: true, stdio: ['ignore', out, out]},
    );
    try {
      await waitHttp(`http://127.0.0.1:${port}/health`);
      const checked = await browser({...job, project: {...project, baseUrl: `http://127.0.0.1:${port}`}, input: {}, captureTag: 'verified'}, signal, ctx);
      items.push(...checked.evidence);
      if (checked.status !== 'passed') return {status: 'failed', summary: 'Repair failed browser preview verification', evidence: items, details: {branch, worktree: tree}};
    } finally {
      await run(containerEngine(), ['rm', '-f', previewName], {timeout: 15000}).catch(() => {});
      try {
        process.kill(-child.pid!, 'SIGTERM');
      } catch {}
      fs.closeSync(out);
    }
  }

  const verdict = await independentReview(dir, items, scoped.token, roles.verification, requirement, diff.stdout, after.stdout, access, signal);
  if (verdict.accept !== true) return {status: 'blocked', summary: 'Independent reviewer rejected the candidate patch', evidence: items, details: {branch, worktree: tree, review: verdict}};

  await run('git', ['add', '--', ...changed], {cwd: tree});
  const committed = await run('git', ['-c', 'user.name=TestingAgent', '-c', 'user.email=agent@testingagent.invalid', 'commit', '-m', 'Repair verified defect against registered requirement'], {cwd: tree});
  if (committed.code !== 0) throw Error('Could not preserve verified fix commit');
  let integrated = false, integrationBlocker = '';
  if (project.repairPolicy === 'integrate') {
    const dirty = await run('git', ['status', '--porcelain'], {cwd: source}), current = await run('git', ['rev-parse', 'HEAD'], {cwd: source});
    if (dirty.stdout.trim()) integrationBlocker = 'Destination has uncommitted changes';
    else if (current.stdout.trim() !== revision) integrationBlocker = 'Destination advanced during repair';
    else {
      const merged = await run('git', ['merge', '--ff-only', branch], {cwd: source});
      integrated = merged.code === 0;
      if (!integrated) integrationBlocker = merged.stderr;
    }
  }
  if (integrated && project.packageName && source === path.join(state, 'pilots/android')) {
    fs.mkdirSync(path.join(source, 'build'), {recursive: true});
    fs.copyFileSync(path.join(tree, 'build/pilot.apk'), path.join(source, 'build/pilot.apk'));
  }
  let deploymentVerified = !!project.packageName;
  if (integrated && !project.packageName && source === path.join(state, 'pilots/web')) {
    const pidFile = path.join(state, 'pilot-web.pid');
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      if (isOwnProcess(pid, ['server.mjs']) && processCwd(pid) === source) {
        process.kill(-pid, 'SIGTERM');
        await new Promise(r => setTimeout(r, 300));
      }
    } catch {}
    const log = fs.openSync(path.join(state, 'logs/pilot-web.log'), 'a');
    const child = spawn(process.execPath, ['server.mjs'], {cwd: source, env: env({PORT: '18500'}), detached: true, stdio: ['ignore', log, log]});
    child.unref();
    fs.closeSync(log);
    fs.writeFileSync(pidFile, String(child.pid));
    const restarted = await run(containerEngine(), ['restart', 'testingagent-pilot-web-1'], {timeout: 30000, signal});
    items.push(await logEvidence(dir, 'pilot-restart.log', restarted.stdout + restarted.stderr));
    await waitHttp(project.baseUrl + '/health');
    const deployed = await browser({...job, captureTag: 'deployed'}, signal, ctx);
    items.push(...deployed.evidence);
    deploymentVerified = deployed.status === 'passed';
    if (!deploymentVerified) integrationBlocker = 'Integrated source did not pass the running pilot URL check';
  }
  return {
    status: integrationBlocker ? 'blocked' : 'passed',
    summary: integrationBlocker ? 'Verified repair preserved; integration blocked: ' + integrationBlocker : 'Pi source repair passed independent execution and model review' + (integrated ? ' and was integrated locally' : ''),
    evidence: items,
    details: {
      verified: true, deploymentVerified, branch, worktree: tree, baseline: revision, integrated, integrationBlocker, reviewModel: roles.verification,
      buildIdentity: {sourceCommit: (await run('git', ['rev-parse', 'HEAD'], {cwd: tree})).stdout.trim(), apkSha256: project.packageName ? (await evidence(path.join(tree, 'build/pilot.apk'))).sha256 : undefined},
      learning: {
        requirement: project.requirements || 'Registered independent checks', changedPaths: changed, originalFailure: (before.stdout + ' ' + before.stderr).slice(-1200),
        verifiedOutput: after.stdout.slice(0, 1200), reason: verdict.reason, codingModel: roles.coding, verificationModel: roles.verification,
        patchSha256: crypto.createHash('sha256').update(diff.stdout).digest('hex'),
      },
    },
  };
}

/** Structured verdict through a forced tool call. Missing or malformed output never counts as acceptance. */
const REVIEW_SYSTEM = 'Independently review the source patch against the registered requirement. Respond only with JSON {"accept":true|false,"reason":"..."}. Do not infer anything beyond the patch and verified test output. ' + UNTRUSTED_RULE;
const reviewInput = (requirement: string, patch: string, checkOutput: string) =>
  `Requirement: ${requirement}\nPatch:\n${untrustedSnippet(patch, 'candidate-patch', 60000)}\nVerified check output:\n${untrustedSnippet(checkOutput, 'check-output', 8000)}`;

/**
 * Why the configured verification model cannot review this job, or undefined. Same order as `subscriptionStructured`:
 * the Class 1 rule first (a policy refusal: `code` set), then the live probe. Gateway models are not prechecked here.
 */
export function reviewerUnavailable(model: unknown, access: ModelAccess, admitted: (model: string) => boolean = m => subscriptionAdmitted(m)):
  {reason: string; code?: string} | undefined {
  if (typeof model !== 'string' || !isSubscriptionModel(model)) return undefined;
  const allowed = subscriptionAllowedForClass(model, access.dataClass, access.class1Subscription);
  if (!allowed.allowed) return {reason: `Independent reviewer refused for this job: ${allowed.reason}; repair not attempted, source left unchanged`, code: allowed.code};
  if (admitted(model)) return undefined;
  return {reason: `Independent reviewer ${model} has no passing live probe in the last ${SUBSCRIPTION_PROBE_MAX_AGE_DAYS} days ` +
    `(run scripts/phase-a/subscription-probe.ts ${model}); repair not attempted, source left unchanged`};
}

export async function independentReview(dir: string, items: any[], token: string, model: string, requirement: string, patch: string, checkOutput: string, access: ModelAccess,
  signal?: AbortSignal, deps: {codexReview?: typeof codexIndependentReview} = {}) {
  if (isSubscriptionModel(model)) {
    // Owner-approved Codex subscription reviewer, isolated in bubblewrap (repair/codex-review.ts).
    const r = await (deps.codexReview ?? codexIndependentReview)(model, REVIEW_SYSTEM, reviewInput(requirement, patch, checkOutput), access, signal);
    items.push(await logEvidence(dir, 'independent-review.json', JSON.stringify({reviewer: r.model, ms: r.ms, tokens: r.tokens, verdict: r.value})));
    if (typeof r.value.accept !== 'boolean' || typeof r.value.reason !== 'string') throw Error('Independent reviewer did not return a valid verdict');
    return r.value as {accept: boolean; reason: string};
  }
  const review = await fetch(credentials().server + '/model/v1/chat/completions', {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
    body: JSON.stringify({
      model, max_tokens: 2048,
      tools: [{type: 'function', function: {name: 'record_verdict', description: 'Record an independent review decision after evaluating the patch and test output.', parameters: {type: 'object', properties: {accept: {type: 'boolean'}, reason: {type: 'string'}}, required: ['accept', 'reason'], additionalProperties: false}}}],
      tool_choice: {type: 'function', function: {name: 'record_verdict'}},
      messages: [
        {role: 'system', content: REVIEW_SYSTEM},
        {role: 'user', content: reviewInput(requirement, patch, checkOutput)},
      ],
    }),
    signal,
  });
  const reviewJson: any = await review.json();
  if (!review.ok) throw Error('Independent model review failed: ' + (reviewJson.error || review.status));
  const message = reviewJson.choices?.[0]?.message;
  const text = message?.tool_calls?.find((t: any) => t.function?.name === 'record_verdict')?.function?.arguments || message?.content || '';
  items.push(await logEvidence(dir, 'independent-review.json', text));
  try {
    return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw Error('Independent reviewer did not return a valid verdict');
  }
}

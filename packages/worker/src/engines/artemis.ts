import fs from 'node:fs';
import path from 'node:path';
import {devicePackage, type EngineResult} from '../../../contracts/src/index.ts';
import {root, state, run, api, evidence, evidenceDir, logEvidence, credentials} from '../runtime.ts';
import {DeviceBroker} from '../android/broker.ts';
import {androidCapture, deviceReady} from '../android/adb.ts';
import {jobPackage} from '../android/policy.ts';
import type {EngineContext} from './types.ts';

const PILOT_GOAL =
  'In the locked TestingAgent pilot app, tap Calculate total once, read the exact displayed total, and save it in a note. This exploration is complete when the displayed value is recorded, regardless of whether it equals $15.00. Record a mismatch if any; do not try to make the displayed value change. Do not open other apps, change settings, purchase anything, or clear data.';
const NODES = ['planner', 'operator', 'operator_summarizer', 'summarizer', 'log_reader_sub_agent', 'log_analyzer', 'diagnoser', 'checker', 'planner_avatar', 'history_analyzer_expert', 'diagnoser_expert', 'explorer', 'history_analyzer', 'validator_pixel_safety_net', 'planner_validation', 'output_analyzer', 'outputter', 'hopper', 'video_analyzer', 'object_detector', 'step_summarizer'];

/** Bounded Artemis exploration locked to the job's allowlisted package. Product acceptance stays with Maestro. */
export async function artemis(job: any, signal?: AbortSignal, ctx: EngineContext = {}): Promise<EngineResult> {
  const pkg = jobPackage(job);
  if (!job.device_id) throw Error('Device id required');
  const broker = new DeviceBroker(job.device_id, pkg, ctx.guard, signal);
  await deviceReady(broker);
  const goal = job.input.goal || (pkg === devicePackage ? PILOT_GOAL : undefined);
  if (!goal) throw Error('Artemis goal required for ' + pkg);
  const dir = evidenceDir(job.id);
  const token = await api(`/api/v1/jobs/${job.id}/model-token`, {}, job);
  const roles = job.modelRoles || JSON.parse(fs.readFileSync(path.join(state, 'model-roles.json'), 'utf8'));
  const base = {provider: 'openai', model: roles.vision, temperature: 0, enable_grounding: false, fallback: {provider: 'openai', model: roles.vision}};
  const config = {
    default: base,
    nodes: Object.fromEntries(NODES.map(n => [n, {...base}])),
    agent: {
      flash: {max_turns: 15, explorer_mode: 'pro', step_summarizer: {enabled: false}},
      pro: {explorer: {mode: 'pro'}, planner_validation: {enabled: false}, committee: {enabled: false}, checker: {enabled: false, final_check: false, final_check_max_attempts: 1, checkpoint_max_repairs: 1, assert_failure_policy: 'halt'}, video_analyzer: {enabled: false}},
      memory: {transcript: {enabled: false}, runtime: {max_concurrency: 1, retry_limit: 1}, chunking: {model: roles.vision}},
    },
  };
  const configPath = path.join(dir, 'artemis.jsonc');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  await broker.launch();
  ctx.guard?.assertValid();
  const result = await run(
    path.join(root, '.tools/artemis-venv/bin/artemis'),
    ['run', goal, '--standalone', '--profile', 'pro', '--locked-app', pkg, '--device-serial', job.device_id, '--explorer-pro-mode', 'pro', '--disable-committee', '--disable-planner-validation', '--verification-level', job.input.verificationLevel || 'off', '--test-name', 'testingagent-' + job.id, '--traces-path', path.join(dir, 'compiled-traces')],
    {
      timeout: 240000,
      signal,
      env: {OPENAI_API_KEY: token.token, OPENAI_BASE_URL: credentials().server + '/model/v1', ARTEMIS_ARTEMIS_JSONC: configPath, ARTEMIS_APP_DIR: path.join(dir, 'artemis-state'), ARTEMIS_TRACES_DIR: path.join(dir, 'artemis-traces'), ARTEMIS_STANDALONE: '1', ARTEMIS_USE_USER_DIR: 'true', POSTHOG_DISABLED: 'true', ANONYMIZED_TELEMETRY: 'false'},
    },
  );
  const items: any[] = [await logEvidence(dir, 'artemis.log', result.stdout + '\n' + result.stderr), await evidence(configPath)];
  try {
    items.push(await androidCapture(broker, dir));
  } catch (e) {
    items.push(await logEvidence(dir, 'missing-screenshot.txt', String(e)));
  }
  let index = 0;
  const collect = async (p: string) => {
    for (const f of fs.readdirSync(p, {withFileTypes: true})) {
      const full = path.join(p, f.name);
      if (f.isDirectory()) await collect(full);
      else if (/\.(png|mp4|json|html)$/.test(f.name) && fs.statSync(full).size < 30 * 1024 * 1024) {
        const dest = path.join(dir, `artemis-${++index}-` + f.name.replace(/[^a-zA-Z0-9._-]/g, '_'));
        fs.copyFileSync(full, dest);
        items.push(await evidence(dest));
      }
    }
  };
  for (const d of [path.join(dir, 'artemis-traces'), path.join(dir, 'compiled-traces')]) if (fs.existsSync(d)) await collect(d);
  // Artemis task completion and product correctness are deliberately separate.
  return {
    status: result.code === 0 ? 'passed' : 'failed',
    summary: result.code === 0 ? 'Artemis completed the locked-package exploration; acceptance is verified separately' : 'Artemis exploration failed or was bounded by timeout',
    evidence: items,
    exitCode: result.code,
    details: {deviceId: job.device_id, packageName: pkg, profile: 'pro', productAcceptance: 'requires independent Maestro check'},
  };
}

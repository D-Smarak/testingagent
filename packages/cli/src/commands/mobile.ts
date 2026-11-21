import fs from 'node:fs';
import path from 'node:path';
import type {Command} from 'commander';
import {secretDir} from '../../../../apps/coordinator/src/config.ts';
import {adminApi, projectByName, show, waitJob} from '../api.ts';

const attachedSerial = () => (fs.existsSync(path.join(secretDir, 'device.json')) ? JSON.parse(fs.readFileSync(path.join(secretDir, 'device.json'), 'utf8')).serial : undefined);

export function register(program: Command) {
  const mobile = program.command('mobile').description('AI-driven and goal-directed mobile exploration');
  mobile
    .command('explore')
    .argument('<project>', 'Registered project name')
    .option('--goal <text>', 'Specific feature or user journey to investigate (omit for autonomous exploration)')
    .option('--mode <authMode>', 'Auth strategy: auto, signin, signup, none', 'auto')
    .option('--steps <n>', 'Maximum exploration steps (3-60)', '25')
    .option('--minutes <n>', 'Maximum duration in minutes (1-30)', '12')
    .option('--model <id>', 'Model or tier (e.g. tier:vision, codex:gpt-6-luna)', 'tier:vision')
    .option('--device <serial>', 'Authorized Android device serial (defaults to attached device)')
    .option('--env <name>', 'Environment name (defaults to first local environment)')
    .option('--target <id>', 'Flutter target id (defaults to first flutter target)')
    .option('--package <name>', 'Allowlisted Android package (defaults to dev flavor)')
    .option('--account-role <role>', 'Declared account role for signin (default userA)')
    .option('--clear-state', 'Clear granted app data before launching')
    .option('--skip-install', 'Use the already-installed granted dev package without reinstalling')
    .option('--build-job <id>', 'Verified local build job id')
    .option('--build-sha256 <digest>', 'Verified local APK SHA-256')
    .option('--wait', 'Wait for job completion')
    .action(async (name, opts) => {
      const p = await projectByName(name);
      const targets: any[] = p.config?.targets ?? [];
      const target = opts.target ? targets.find(t => t.id === opts.target) : targets.find(t => t.kind === 'flutter');
      if (!target || target.kind !== 'flutter') throw Error('Project has no matching Flutter target');
      const pkg = opts.package ?? target.flavors?.dev?.packageName ?? target.flavors?.stg?.packageName;
      if (!pkg) throw Error('Could not resolve an allowlisted package for this Flutter target');
      const device = opts.device ?? attachedSerial();
      if (!device) throw Error('No device specified; pass --device <serial> or run testingagent device attach');
      const input: Record<string, unknown> = {
        authMode: opts.mode,
        maxSteps: Number(opts.steps),
        maxMinutes: Number(opts.minutes),
        model: opts.model,
        clearState: Boolean(opts.clearState),
        skipInstall: Boolean(opts.skipInstall),
      };
      if (opts.goal) input.goal = opts.goal;
      if (opts.accountRole) input.accountRole = opts.accountRole;
      if (opts.buildJob) input.buildJobId = opts.buildJob;
      if (opts.buildSha256) input.buildSha256 = opts.buildSha256;
      const job = await adminApi('/jobs', {
        projectId: p.id,
        engine: 'mobile-explore',
        deviceId: device,
        environment: opts.env ?? target.environment,
        packageName: pkg,
        targetId: target.id,
        input,
      });
      if (opts.wait) await waitJob(job.id);
      else show(job);
    });
}

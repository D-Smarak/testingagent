import fs from 'node:fs';
import path from 'node:path';
import type {Command} from 'commander';
import {root, state, secretDir} from '../paths.ts';
import {devicePackage, testProjectSummaries} from '../../../contracts/src/index.ts';
import {adminApi, projectByName, show, waitJob} from '../api.ts';
import {checked, startPilotWeb} from '../processes.ts';
import {hasSelection, runSelection, selectionOptions} from './test-runs.ts';

const attachedSerial = () => (fs.existsSync(path.join(secretDir, 'device.json')) ? JSON.parse(fs.readFileSync(path.join(secretDir, 'device.json'), 'utf8')).serial : undefined);

const pilotAndroid = () => ({
  name: 'pilot-android', packageName: devicePackage, sourcePath: path.join(state, 'pilots/android'), apkPath: path.join(state, 'pilots/android/build/pilot.apk'),
  writablePaths: ['src'], testCommand: ['python3', path.join(root, 'fixtures/android/unit-check.py')], maestroFlow: path.join(root, 'fixtures/android/check.yaml'), repairPolicy: 'integrate',
});

export function register(program: Command) {
  const project = program.command('project');
  project.command('add').requiredOption('--file <path>', 'JSON project manifest (Phase 1 or schemaVersion 2)').action(async opts => show(await adminApi('/projects', JSON.parse(fs.readFileSync(path.resolve(opts.file), 'utf8')))));
  project.command('list').option('--json', 'Print JSON').action(async () => show(testProjectSummaries(await adminApi('/projects'))));
  program.command('env').command('list').option('--json').action(async () => show(await adminApi('/environments')));

  selectionOptions(program
    .command('test')
    .description('Test a project: choose test types (one, several in order, a group, all, failed ones, what a change affects), or start one engine')
    .argument('<project>')
    .argument('[types...]', 'Test types in the order to run, by short name, number or full name; see "test-types"'))
    .option('--engine <name>', 'Start one engine directly instead of a test type')
    .option('--device <serial>')
    .option('--env <name>', 'Environment (Phase A projects)')
    .option('--package <name>', 'Allowlisted Android package for device engines')
    .option('--target <id>', 'Target id from the project manifest')
    .option('--scenario <id>', 'Reviewed Android flow id')
    .option('--build-job <id>', 'Local Flutter build job to install')
    .option('--build-sha256 <digest>', 'Expected SHA-256 of that local APK')
    .option('--certificate-sha256 <digest>', 'Loopback HTTPS certificate SHA-256 for a dev build')
    .option('--input <json>', 'Extra engine input as JSON, e.g. {"incidentIds":[...]} (diagnose) or {"sourceJobIds":[...],"maxImages":12} (ux-review); with test types: input per type, e.g. {"exploratory":{"useModel":false}}')
    .option('--wait', 'Wait for the result; exit code 0 passed, 1 findings, 2 no complete answer')
    .action(async (name, types, opts) => {
      if (hasSelection(types, opts)) {
        const other = ['engine', 'device', 'package', 'scenario', 'buildJob', 'buildSha256', 'certificateSha256'].filter(k => opts[k] !== undefined);
        if (other.length) throw Error(`A test type decides its own engine; leave out ${other.map(k => '--' + k.replace(/[A-Z]/g, c => '-' + c.toLowerCase())).join(', ')}`);
        return runSelection(name, types, opts);
      }
      const p = await projectByName(name);
      const device = opts.device || (p.config.packageName || opts.package ? attachedSerial() : undefined);
      const extra = opts.input ? JSON.parse(opts.input) : {};
      if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw Error('--input must be a JSON object');
      const input = {...extra, buildJobId: opts.buildJob ?? extra.buildJobId, buildSha256: opts.buildSha256 ?? extra.buildSha256, pinnedSha256: opts.certificateSha256 ?? extra.pinnedSha256};
      const job = await adminApi('/jobs', {projectId: p.id, engine: opts.engine || (p.config.packageName ? 'maestro' : 'playwright'),
        deviceId: device, environment: opts.env, packageName: opts.package, targetId: opts.target, scenarioId: opts.scenario, input});
      if (opts.wait) await waitJob(job.id);
      else show(job);
    });

  program.command('investigate').argument('<project>').argument('<question>')
    .option('--recipe <id>', 'Select a reviewed recipe explicitly')
    .option('--env <name>', 'Select the local environment')
    .option('--deterministic-only', 'Record probe evidence without a model call')
    .option('--wait', 'Wait for the investigation result')
    .action(async (name, question, opts) => {
      const project = await projectByName(name);
      const job = await adminApi('/jobs', {projectId: project.id, engine: 'investigate', environment: opts.env,
        input: {question, recipe: opts.recipe, deterministicOnly: opts.deterministicOnly === true}});
      if (opts.wait) await waitJob(job.id);
      else show({jobId: job.id, status: job.status});
    });

  program.command('retry').argument('<job>').option('--wait').action(async (id, opts) => {
    await adminApi('/jobs/' + id + '/retry', {reason: 'Retry after recoverable interruption'});
    if (opts.wait) await waitJob(id);
    else show({jobId: id, status: 'queued'});
  });

  program.command('reproduce').argument('<job>', 'Completed local read-only job').option('--wait').action(async (id, opts) => {
    const job = await adminApi('/jobs/' + encodeURIComponent(id) + '/reproduce', {});
    if (opts.wait) await waitJob(job.id);
    else show(job);
  });

  program.command('repair').argument('<incident>').option('--wait').action(async (id, opts) => {
    const incident = await adminApi('/incidents/' + id);
    const p = await projectByName(incident.project_id);
    const job = await adminApi('/jobs', {projectId: p.id, engine: 'repair', deviceId: p.config.packageName ? attachedSerial() : undefined, input: {incidentId: id}});
    if (opts.wait) await waitJob(job.id);
    else show(job);
  });

  const incident = program.command('incident');
  incident.command('show').argument('<id>').option('--evidence').action(async id => show(await adminApi('/incidents/' + id)));
  incident
    .command('dismiss')
    .argument('<id>')
    .requiredOption('--reason <text>', 'Why this is a false positive or accepted risk (recorded and audited)')
    .action(async (id, opts) => show(await adminApi('/incidents/' + id + '/dismiss', {reason: opts.reason})));
  incident.command('list').option('--open').option('--json').action(async opts => show(await adminApi('/incidents' + (opts.open ? '?open=true' : ''))));

  const pilot = program.command('pilot');
  pilot.command('init').action(async () => {
    await checked('python3', ['scripts/pilots.py']);
    await checked('python3', ['scripts/build-android.py', path.join(state, 'pilots/android')]);
  });
  pilot.command('start').action(async () => {
    startPilotWeb();
    const serial = attachedSerial();
    if (!serial) throw Error('Attach the pilot device first: testingagent device attach');
    let p = (await adminApi('/projects')).find((p: any) => p.name === 'pilot-android');
    if (!p) p = await adminApi('/projects', pilotAndroid());
    const install = await adminApi('/jobs', {projectId: p.id, engine: 'install', deviceId: serial, input: {}});
    await waitJob(install.id);
    console.log('Pilot web URL: http://127.0.0.1:18500');
  });
  pilot.command('register').action(async () => {
    show(await adminApi('/projects', {name: 'pilot-web', baseUrl: 'http://127.0.0.1:18500', sourcePath: path.join(state, 'pilots/web'), writablePaths: ['src'], testCommand: ['node', path.join(root, 'fixtures/web/unit-check.mjs')], startCommand: ['node', 'server.mjs'], browserTest: path.join(root, 'fixtures/web/check.mjs'), repairPolicy: 'integrate'}));
    show(await adminApi('/projects', pilotAndroid()));
  });
}

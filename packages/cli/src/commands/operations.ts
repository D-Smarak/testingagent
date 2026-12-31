import type {Command} from 'commander';
import {RUN_EXIT, type RunEnvelope} from '../../../contracts/src/index.ts';
import {adminApi, projectByName, show} from '../api.ts';

/** A5 operations: schedules, scheduler switch, breakers, retention, and the CI run envelope. */
export function register(program: Command) {
  const schedule = program.command('schedule').description('24/7 schedules declared in project manifests');
  schedule.command('list').action(async () => show(await adminApi('/schedules')));
  schedule.command('runs').argument('<id>').action(async id => show(await adminApi(`/schedules/${encodeURIComponent(id)}/runs`)));
  for (const action of ['enable', 'disable', 'run-now'])
    schedule.command(action).argument('<name-or-id>').action(async id => show(await adminApi(`/schedules/${encodeURIComponent(id)}/${action}`, {}, 'POST', 120_000)));
  program.command('scheduler').description('Turn the coordinator scheduler on or off').argument('<state>', 'on | off').action(async state => {
    if (!['on', 'off'].includes(state)) throw Error('Use on or off');
    show(await adminApi('/settings/scheduler', {enabled: state === 'on'}, 'PUT'));
  });
  program.command('protect-host').description('Refuse every project and job that targets these hosts on this install (cannot be undone here)')
    .argument('<hosts...>', 'e.g. example.com 127.0.0.1:8000')
    .action(async (hosts: string[]) => show(await adminApi('/settings/protected-hosts', {hosts}, 'PUT')));
  program.command('breakers').description('Circuit breakers: target health, model availability, cooldowns and quotas').action(async () => show(await adminApi('/breakers')));
  const retention = program.command('retention').description('Evidence retention (passing evidence only; incidents and Phase 1 evidence are kept)');
  const q = (o: any) => [o.project ? 'project=' + encodeURIComponent(o.project) : '', o.days !== undefined ? 'days=' + Number(o.days) : '', o.scheduledOnly ? 'scheduledOnly=true' : ''].filter(Boolean).join('&');
  retention.command('plan').option('--project <name>').option('--days <n>', 'Override the age threshold for passing evidence (fractions allowed)').option('--scheduled-only', 'Only evidence of scheduler-created jobs').action(async o => show(await adminApi('/retention/plan' + (q(o) ? '?' + q(o) : ''), undefined, 'GET', 120_000)));
  retention.command('run').option('--project <name>').option('--days <n>').option('--scheduled-only').action(async o =>
    show(await adminApi('/retention/run', {project: o.project, days: o.days !== undefined ? Number(o.days) : undefined, scheduledOnly: o.scheduledOnly === true}, 'POST', 600_000)));

  program
    .command('run')
    .description('Run a manifest suite and print a testingagent.run.v1 result (exit 0 pass, 1 new P0/P1, 2 blocked, 3 policy, 4 usage)')
    .argument('<project>')
    .requiredOption('--suite <name>')
    .option('--env <name>')
    .option('--json', 'Print only the JSON envelope')
    .option('--timeout-minutes <n>', 'Give up waiting after this long', '120')
    .action(async (name, opts) => {
      const startedAt = new Date().toISOString();
      const finish = (env: Omit<RunEnvelope, 'schema' | 'finishedAt' | 'exitCode' | 'outcome'>, outcome: keyof typeof RUN_EXIT) => {
        const envelope: RunEnvelope = {schema: 'testingagent.run.v1', ...env, finishedAt: new Date().toISOString(), outcome, exitCode: RUN_EXIT[outcome]};
        console.log(JSON.stringify(envelope, null, opts.json ? 0 : 2));
        process.exitCode = envelope.exitCode;
      };
      let p: any;
      try {
        p = await projectByName(name);
      } catch {
        return finish({project: name, suite: opts.suite, startedAt, jobs: [], newIncidents: []}, 'usage');
      }
      const templates: any[] = p.config?.suites?.[opts.suite];
      if (!Array.isArray(templates) || !templates.length) return finish({project: name, suite: opts.suite, startedAt, jobs: [], newIncidents: []}, 'usage');
      const jobs: any[] = [];
      for (const t of templates) {
        try {
          jobs.push(await adminApi('/jobs', {projectId: p.id, engine: t.engine, environment: opts.env ?? t.environment, targetId: t.target, input: t.input ?? {}, maxAttempts: 1}));
        } catch (e) {
          return finish({project: name, suite: opts.suite, environment: opts.env, startedAt, jobs: jobs.map(j => ({id: j.id, engine: j.engine, status: 'queued', summary: ''})), newIncidents: []}, /policy|not permitted|denied/i.test(String(e)) ? 'policy' : 'usage');
        }
      }
      const deadline = Date.now() + Number(opts.timeoutMinutes) * 60_000;
      let done: any[] = [];
      while (Date.now() < deadline) {
        done = await Promise.all(jobs.map(j => adminApi('/jobs/' + j.id)));
        if (done.every(j => !['queued', 'running'].includes(j.status))) break;
        await new Promise(r => setTimeout(r, 5000));
      }
      const ids = new Set(jobs.map(j => j.id));
      const incidents = (await adminApi('/incidents?open=true')).filter((i: any) => ids.has(i.job_id) && ['P0', 'P1'].includes(i.severity) && new Date(i.created_at).getTime() >= new Date(startedAt).getTime());
      const summary = {project: name, suite: opts.suite, environment: opts.env, startedAt, jobs: done.map(j => ({id: j.id, engine: j.engine, status: j.status, summary: String(j.result?.summary ?? '').slice(0, 300)})),
        newIncidents: incidents.map((i: any) => ({id: i.id, severity: i.severity, title: i.title, location: i.location}))};
      if (done.some(j => ['queued', 'running'].includes(j.status))) return finish(summary, 'blocked');
      if (incidents.length) return finish(summary, 'newSevereFindings');
      if (done.some(j => j.status === 'blocked' || j.status === 'cancelled')) return finish(summary, 'blocked');
      finish(summary, 'passed');
    });
}

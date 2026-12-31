import type {Command} from 'commander';
import {RUN_EXIT, teamLimitsSchema} from '../../../contracts/src/index.ts';
import {show} from '../api.ts';
import {formatTeam, runTeam} from '../team.ts';

export function register(program: Command) {
  program.command('team').description('A planner picks test types and explorers for this app, they run, and a second model call tries to disprove each finding')
    .argument('<project>').option('--goal <text>', 'What you want to know, in plain words').option('--env <name>').option('--target <id>')
    .option('--steps <n>', 'Exploring steps of all explorers together (default 24)').option('--tokens <n>', 'Hard limit on model tokens (default 600000)').option('--minutes <n>', 'Time for the test types (default 15)')
    .option('--explorers <n>', 'At most this many (default 3)').option('--types <n>', 'At most this many test types (default 10)').option('--json', 'Print JSON')
    .action(async (project, o) => {
      const given = Object.entries({steps: o.steps, tokens: o.tokens, minutes: o.minutes, specialists: o.explorers, types: o.types}).filter(([, v]) => v !== undefined).map(([k, v]) => [k, Number(v)]);
      const report = await runTeam({project, goal: o.goal, environment: o.env, target: o.target, limits: teamLimitsSchema.parse(Object.fromEntries(given)), log: o.json ? undefined : line => console.log(line)});
      if (o.json) show(report);
      else console.log('\n' + formatTeam(report));
      const complete = report.types.every(t => ['passed', 'failed'].includes(t.status)) && report.explorers.length === report.plan.specialists.length && report.explorers.every(e => ['passed', 'failed'].includes(e.status));
      process.exitCode = report.findings.length ? RUN_EXIT.newSevereFindings : complete ? RUN_EXIT.passed : RUN_EXIT.blocked;
    });
}

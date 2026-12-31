import type {Command} from 'commander';
import {RUN_EXIT, teamLimitsSchema} from '../../../contracts/src/index.ts';
import {show} from '../api.ts';
import {formatTeam, runTeam, type TeamReport} from '../team.ts';

/** A plan without any test or explorer tested nothing, so it is no pass. */
export const teamExit = (r: Pick<TeamReport, 'findings' | 'types' | 'explorers' | 'plan'>) => r.findings.length ? RUN_EXIT.newSevereFindings
  : r.types.length + r.explorers.length > 0 && r.explorers.length === r.plan.specialists.length && [...r.types, ...r.explorers].every(x => ['passed', 'failed'].includes(x.status)) ? RUN_EXIT.passed : RUN_EXIT.blocked;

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
      process.exitCode = teamExit(report);
    });
}

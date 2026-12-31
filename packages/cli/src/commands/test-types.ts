import type {Command} from 'commander';
import {adminApi, show} from '../api.ts';
import {attached} from '../processes.ts';
import {runSelection} from './test-runs.ts';
import {TEST_TYPE_GROUPS, type TestTypeStatus} from '../../../contracts/src/index.ts';

const PROOFS = ['planted', 'clean', 'target'] as const;

/** One line per type, grouped, with what is still missing. */
export function formatTestTypes(types: TestTypeStatus[]) {
  const count = (state: string) => types.filter(t => t.state === state).length;
  const lines = [`Test types: working ${count('working')}, partial ${count('partial')}, missing ${count('missing')}, not applicable ${count('not-applicable')}`];
  let group = '';
  for (const t of types) {
    if (t.group !== group) lines.push('', TEST_TYPE_GROUPS[group = t.group]);
    lines.push(`${String(t.id).padStart(3)}  ${t.state.padEnd(14)} ${t.key.padEnd(24)} ${t.name}${t.engine ? ` (${t.engine})` : ''}`);
    if (t.state === 'partial') lines.push(`       ${PROOFS.map(p => `${p}: ${t.proofs[p].ok ? 'yes' : t.proofs[p].reason}`).join('; ')}`);
    if (t.gap) lines.push(`       ${t.gap}`);
  }
  return lines.join('\n');
}

export function register(program: Command) {
  const command = program
    .command('test-types')
    .description('The 64 standard QA test types and their state, computed from job results')
    .option('--project <name>', 'Only count this project as the real target')
    .option('--json', 'Print the raw JSON')
    .action(async opts => {
      const types = await adminApi('/test-types' + (opts.project ? `?project=${encodeURIComponent(opts.project)}` : ''));
      if (opts.json) return show(types);
      console.log(formatTestTypes(types));
    });
  command
    .command('bench')
    .description('Run the test types against the bench shop with planted defects and its clean twin; report found, missed and false alarms')
    .option('--types <list>', 'Only these types, comma separated (short names or numbers)')
    .option('--record', 'Save the result as the new baseline')
    .option('--serve', 'Prepare and serve both shops until stopped')
    .action(async opts => {
      if (opts.serve && (opts.types !== undefined || opts.record)) throw Error('--serve cannot be combined with --types or --record');
      await attached(process.execPath, ['--import', 'tsx', 'scripts/ta-bench/types.ts',
        ...(opts.types !== undefined ? ['--types', opts.types] : []), ...(opts.record ? ['--record'] : []), ...(opts.serve ? ['--serve'] : [])]);
    });
  command
    .command('run')
    .description('Run one test type; the same as "test <project> <type>"')
    .argument('<type>', 'Short name, number or full name, e.g. accessibility')
    .argument('<project>')
    .option('--env <name>', 'Environment')
    .option('--target <id>', 'Only this target of the project')
    .option('--input <json>', 'Extra engine input as JSON')
    .option('--dry-run', 'Only show the plan')
    .option('--json', 'Print JSON')
    .option('--wait')
    .action(async (testType, name, opts) => runSelection(name, [testType], {...opts, input: opts.input ? JSON.stringify({[testType]: JSON.parse(opts.input)}) : undefined}));
}

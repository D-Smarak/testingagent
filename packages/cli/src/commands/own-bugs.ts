import type {Command} from 'commander';
import {adminApi, show} from '../api.ts';
import {OWN_ISSUE_STATES} from '../../../contracts/src/own-issues.ts';

const age = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : s < 172800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

/** One line per issue: what the lead agent works from (most recent first, fixed last). */
export function formatOwnBugs(r: {issues: any[]; counts: Record<string, number>}) {
  const lines = [`TestingAgent issues: new ${r.counts.new}, labelled ${r.counts.labelled}, fixing ${r.counts.fixing}, fixed ${r.counts.fixed}`];
  for (const i of r.issues) {
    const labels = Array.isArray(i.labels) && i.labels.length ? ` [${i.labels.join(',')}]` : '';
    const fix = i.fixed_commit ? ` fixed in ${String(i.fixed_commit).slice(0, 12)}` : '';
    lines.push(`${String(i.state).padEnd(8)} x${String(i.occurrence_count).padEnd(4)} ${age(i.last_seen_at).padStart(4)} ago  ${i.id}  ${i.title}${labels}${fix}`);
  }
  if (!r.issues.length) lines.push('(none)');
  return lines.join('\n');
}

/** D-42: TestingAgent's own bugs, for the lead agent on `contabo`. */
export function register(program: Command) {
  program
    .command('own-bugs')
    .description("List TestingAgent's own issues (testingagent-issue): jobs that ended because of TestingAgent, not the app")
    .option('--open', 'Only new, labelled and fixing issues')
    .option('--limit <n>', 'At most this many issues', '100')
    .option('--json', 'Print the raw JSON')
    .action(async opts => {
      const r = await adminApi(`/own-bugs?limit=${encodeURIComponent(opts.limit)}${opts.open ? '&open=true' : ''}`);
      if (opts.json) return show(r);
      console.log(formatOwnBugs(r));
    });
  program
    .command('own-bug')
    .description('Show one TestingAgent issue, or move it: new → labelled → fixing → fixed (--commit required for fixed)')
    .argument('<id>', 'Issue id')
    .option('--state <state>', `One of ${OWN_ISSUE_STATES.join(', ')}`)
    .option('--label <label...>', 'Labels to set (replaces the list)')
    .option('--commit <sha>', 'The fixing commit (with --state fixed)')
    .option('--note <text>', 'A short note for the next agent')
    .action(async (id, opts) => {
      if (!opts.state) {
        if (opts.label || opts.commit || opts.note) throw Error('--label, --commit and --note need --state');
        return show(await adminApi(`/own-bugs/${encodeURIComponent(id)}`));
      }
      show(await adminApi(`/own-bugs/${encodeURIComponent(id)}/state`, {
        state: opts.state, ...(opts.label ? {labels: opts.label} : {}), ...(opts.commit ? {commit: opts.commit} : {}), ...(opts.note ? {note: opts.note} : {}),
      }));
    });
}

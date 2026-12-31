import type {Command} from 'commander';
import {adminApi, show} from '../api.ts';

export function register(program: Command) {
  program.command('chat').description('Say in your own words what to test, or ask about a run; the same chat as in the dashboard')
    .argument('<project>').argument('<message...>').option('--new', 'Start a new conversation').option('--json', 'Print JSON')
    .action(async (project: string, words: string[], o) => {
      const last = o.new ? undefined : (await adminApi('/chat?project=' + encodeURIComponent(project))).conversation;
      const r = await adminApi('/chat', {project, text: words.join(' '), ...(last ? {conversation: last} : {})}, 'POST', 90_000);
      if (o.json) return show(r);
      console.log(r.message.text);
      for (const l of r.message.data.links ?? []) console.log(`  ${l.kind} ${l.id}  ${l.label}`);
      if (r.message.data.proposal) console.log('\nStart it with: testingagent chat ' + project + ' start');
    });
}

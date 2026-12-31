#!/usr/bin/env node
import type {Command} from 'commander';

export {adminApi} from './api.ts';

const argv = process.argv.slice(2);
// C1: the standalone developer MCP client loads only its own module graph (no coordinator, worker or CLI config), so it
// runs on a machine without TestingAgent state and never creates `.state/` or `.secrets/`.
const standaloneMcp = argv[0] === 'mcp' && argv.some(a => a === '--server' || a.startsWith('--server='));

async function fullProgram(): Promise<Command> {
  const {Command} = await import('commander');
  const modules = await Promise.all([
    import('./commands/lifecycle.ts'), import('./commands/worker.ts'), import('./commands/devices.ts'), import('./commands/projects.ts'),
    import('./commands/models.ts'), import('./commands/secrets.ts'), import('./commands/report.ts'), import('./commands/init.ts'),
    import('./commands/operations.ts'), import('./commands/mcp.ts'), import('./commands/build.ts'), import('./commands/developers.ts'),
    import('./commands/own-bugs.ts'), import('./commands/visual.ts'),
  ]);
  const program = new Command().name('testingagent').description('Local testing, evidence and verified repairs').version('0.2.0');
  for (const m of modules) m.register(program);
  return program;
}

try {
  const program = standaloneMcp ? (await import('./mcp-client.ts')).standaloneProgram() : await fullProgram();
  await program.parseAsync(process.argv);
} catch (e) {
  const {redactText} = await import('../../worker/src/shared/redact.ts');
  console.error(redactText(String(e)));
  process.exitCode = 1;
}

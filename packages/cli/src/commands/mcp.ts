import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Command} from 'commander';
import {auditKnowledgeText} from '../../../contracts/src/index.ts';
import {root} from '../../../worker/src/config.ts';
import {createDevMcp, serveStdio} from '../../../integrations/src/dev-mcp.ts';
import {adminApi} from '../api.ts';

const TEMPLATES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../templates/agent-skills');
export const SKILL_TARGETS = {
  'claude-code': (dir: string, name: string) => path.join(dir, '.claude', 'skills', name, 'SKILL.md'),
  cursor: (dir: string, name: string) => path.join(dir, '.cursor', 'rules', name + '.mdc'),
  codex: (dir: string, name: string) => path.join(dir, '.codex', 'skills', name, 'SKILL.md'),
  antigravity: (dir: string, name: string) => path.join(dir, '.agent', 'skills', name, 'SKILL.md'),
} as const;

/** The bundled playbooks, each hygiene-audited (size, prompt-injection markers) before it can be installed. */
export function skillTemplates() {
  return fs.readdirSync(TEMPLATES).filter(f => f.endsWith('.md')).sort().map(f => {
    const body = fs.readFileSync(path.join(TEMPLATES, f), 'utf8');
    const issues = auditKnowledgeText(body, 4000);
    if (issues.length) throw Error(`Skill template ${f} failed the hygiene audit: ${issues.join(', ')}`);
    return {name: f.replace(/\.md$/, ''), body};
  });
}

export function register(program: Command) {
  program.command('guide').description('Print the guide to planning, running and reading tests').action(() => {
    const guide = skillTemplates().find(t => t.name === 'ta-run-tests');
    if (!guide) throw Error('The test run guide is missing from this installation');
    process.stdout.write(guide.body.replace(/^---\n[\s\S]*?\n---\n/, ''));
  });

  program
    .command('mcp')
    .description('Outbound developer MCP (stdio JSON-RPC) for coding agents: warm sessions, preview steps, independent oracles, verify-change, bug repro')
    .option('--project <name>', 'Default project for tools that take one')
    .option('--environment <name>', 'Environment (local only; production is refused)', 'local')
    .option('--server <url>', 'C1 standalone client: remote coordinator URL (use with --token-file; offers only developer tools)')
    .option('--token-file <path>', 'C1 standalone client: developer token file (mode 0600)')
    .action(async opts => {
      if (opts.environment === 'production') throw Error('testingagent mcp refuses production environments');
      if (opts.tokenFile && !opts.server) throw Error('--token-file needs --server');
      if (opts.server) {
        // Normally dispatched by index.ts before this module graph loads; kept here so both entry paths agree.
        if (!opts.tokenFile) throw Error('--server needs --token-file');
        const {runClientMcp} = await import('../mcp-client.ts');
        return runClientMcp({server: opts.server, tokenFile: opts.tokenFile, project: opts.project, environment: opts.environment});
      }
      // The MCP gets only this loopback client; it never sees the admin token or reads secrets itself.
      const server = createDevMcp({call: (method, p, body, timeoutMs) => adminApi(p, body, method, timeoutMs ?? 120_000), root, defaultProject: opts.project, environment: opts.environment});
      await serveStdio(server);
    });

  program
    .command('skills')
    .description('Install TestingAgent SKILL.md playbooks for a coding agent, including ta-run-tests')
    .requiredOption('--target <agent>', 'claude-code | cursor | codex | antigravity')
    .option('--dir <repo>', 'Repository to install into', process.cwd())
    .option('--force', 'Overwrite existing files')
    .option('--print', 'Print the files instead of writing them')
    .action(opts => {
      const place = SKILL_TARGETS[opts.target as keyof typeof SKILL_TARGETS];
      if (!place) throw Error('Unknown --target; use claude-code, cursor, codex or antigravity');
      const dir = fs.realpathSync(path.resolve(opts.dir));
      const written: string[] = [];
      for (const t of skillTemplates()) {
        const file = place(dir, t.name);
        if (!path.resolve(file).startsWith(dir + path.sep)) throw Error('Refusing to write outside --dir');
        const body = opts.target === 'cursor' ? t.body.replace(/^---\n/, '---\nalwaysApply: false\n') : t.body;
        if (opts.print) {
          console.log(`# ${path.relative(dir, file)}\n${body}`);
          continue;
        }
        if (fs.existsSync(file) && !opts.force) {
          console.log(`skip (exists) ${path.relative(dir, file)}`);
          continue;
        }
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, body);
        written.push(path.relative(dir, file));
      }
      if (!opts.print) {
        console.log(JSON.stringify({target: opts.target, dir, written}, null, 2));
        console.log(`\nRegister the MCP server with your agent, e.g. Claude Code:\n  claude mcp add testingagent -- ${path.join(root, 'bin/testingagent')} mcp --project <name>`);
      }
    });
}

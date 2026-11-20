import type {Command} from 'commander';
import {adminApi, show} from '../api.ts';

async function readStdin() {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export function register(program: Command) {
  const secret = program.command('secret').description('Target secrets in OpenBao (testingagent/targets/...). Values are never printed.');
  secret
    .command('put')
    .argument('<path>', 'e.g. testingagent/targets/<project>/local/accounts/user-a')
    .option('--stdin', 'Read a JSON object of string fields from standard input', true)
    .action(async p => {
      const raw = await readStdin();
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        throw Error('Standard input must be a JSON object (values are not echoed)');
      }
      show(await adminApi('/secrets/' + p, body, 'PUT'));
    });
  secret.command('check').argument('<path>').action(async p => show(await adminApi('/secrets/' + p)));
}

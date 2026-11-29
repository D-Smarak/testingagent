import fs from 'node:fs';
import path from 'node:path';
import type {Command} from 'commander';
import {adminApi, show} from '../api.ts';

/** C1: admin-only developer tokens (create shows the token once; list never shows it; revoke is immediate). */
export function register(program: Command) {
  const dev = program.command('developer-token').description('Admin: create, list and revoke `developer` API tokens (C1)');
  dev
    .command('create')
    .requiredOption('--name <name>', 'Who or what the token is for (1-60 characters: letters, digits, . _ -)')
    .option('--expires-days <n>', 'Expire after this many days (default: no expiry)')
    .option('--out <file>', 'Write the token to this new file (mode 0600) instead of printing it')
    .action(async opts => {
      const expiresInDays = opts.expiresDays === undefined ? undefined : Number(opts.expiresDays);
      if (expiresInDays !== undefined && (!Number.isInteger(expiresInDays) || expiresInDays < 1)) throw Error('--expires-days must be a positive integer');
      let out: string | undefined;
      if (opts.out) {
        out = path.resolve(opts.out);
        if (fs.existsSync(out)) throw Error('Refusing to overwrite ' + out);
        if (!fs.existsSync(path.dirname(out))) throw Error('Directory does not exist: ' + path.dirname(out));
      }
      const created = await adminApi('/developer-tokens', {name: opts.name, ...(expiresInDays ? {expiresInDays} : {})});
      if (!out) return show(created);
      const {token, ...meta} = created;
      fs.writeFileSync(out, token + '\n', {mode: 0o600, flag: 'wx'});
      fs.chmodSync(out, 0o600);
      show({...meta, tokenFile: out, note: 'Token written to tokenFile (mode 0600); it is not printed.'});
    });
  dev.command('list').action(async () => show(await adminApi('/developer-tokens')));
  dev.command('revoke').argument('<id>', 'Developer token id').action(async id => show(await adminApi(`/developer-tokens/${encodeURIComponent(id)}/revoke`, {})));
}

import fs from 'node:fs';
import path from 'node:path';
import {Readable} from 'node:stream';
import type {Command} from 'commander';
import {adminApi, adminToken, server, show} from '../api.ts';

const MAX_BYTES = 1.5 * 1024 ** 3;

export function register(program: Command) {
  const build = program.command('build').description('Android builds from elsewhere (dev or staging APKs)');
  build
    .command('upload <apk>')
    .description('Stream an APK to the coordinator and verify it (package allowlist + local test stack check); prints the build job id')
    .requiredOption('--project <name>', 'Project name')
    .option('--environment <name>', 'Environment', 'local')
    .option('--wait', 'Wait for verification and print the final status')
    .action(async (apk: string, opts) => {
      const file = path.resolve(apk);
      const size = fs.statSync(file).size;
      if (!/\.apk$/i.test(file)) throw Error('Only .apk files can be uploaded');
      if (size > MAX_BYTES) throw Error('Build is larger than the 1.5 GB limit');
      const query = new URLSearchParams({fileName: path.basename(file), environment: String(opts.environment)});
      const response = await fetch(`${server}/api/v1/projects/${encodeURIComponent(opts.project)}/builds/upload?${query}`, {
        method: 'POST',
        headers: {Authorization: 'Bearer ' + adminToken(), 'Content-Type': 'application/octet-stream', 'Content-Length': String(size)},
        body: Readable.toWeb(fs.createReadStream(file)) as any,
        duplex: 'half',
        signal: AbortSignal.timeout(Math.min(60 * 60_000, 60_000 + Math.ceil(size / 1024 ** 2) * 2000)),
      } as RequestInit);
      const result: any = await response.json();
      if (!response.ok) throw Error(result.error || 'Upload failed (' + response.status + ')');
      if (!opts.wait) return show(result);
      for (let i = 0; i < 600; i++) {
        const s = await adminApi(`/projects/${encodeURIComponent(opts.project)}/builds/uploads/${result.uploadId}`);
        if (s.status === 'ready' || s.status === 'rejected') {
          show({...result, ...s});
          if (s.status === 'rejected') process.exitCode = 1;
          return;
        }
        await new Promise(r => setTimeout(r, 2000));
      }
      throw Error('Timed out waiting for verification; job ' + result.jobId + ' continues');
    });
  build
    .command('list')
    .description('List usable builds (built here and uploaded)')
    .requiredOption('--project <name>', 'Project name')
    .action(async opts => show(await adminApi(`/projects/${encodeURIComponent(opts.project)}/builds`)));
}

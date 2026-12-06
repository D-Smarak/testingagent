import fs from 'node:fs';
import path from 'node:path';
import type {Command} from 'commander';
import {state} from '../paths.ts';
import {adminApi, adminToken, server, show, streamEvents} from '../api.ts';

/** Raw admin GET (the dossier HTML is not JSON). */
async function adminGet(url: string, timeoutMs = 120_000) {
  const r = await fetch(server + '/api/v1' + url, {headers: {Authorization: 'Bearer ' + adminToken()}, signal: AbortSignal.timeout(timeoutMs)});
  const text = await r.text();
  if (!r.ok) throw Error((() => { try { return JSON.parse(text).error; } catch { return 'API ' + r.status; } })());
  return text;
}

export function register(program: Command) {
  program
    .command('events')
    .description('Follow live coordinator events (M9 SSE: job.updated, job.step, incident.updated, decision_card.*, experiment.updated)')
    .option('--job <id>', 'Only events for one job')
    .option('--types <list>', 'Comma-separated event types')
    .option('--seconds <n>', 'Stop after n seconds (default: until Ctrl-C)')
    .action(async opts => {
      const abort = new AbortController();
      if (opts.seconds) setTimeout(() => abort.abort(), Number(opts.seconds) * 1000).unref();
      process.once('SIGINT', () => abort.abort());
      const query = new URLSearchParams({...(opts.job ? {jobId: String(opts.job)} : {}), ...(opts.types ? {types: String(opts.types)} : {})}).toString();
      await streamEvents(query, f => void console.log(JSON.stringify({event: f.event, id: f.id, ...f.data})), abort.signal).catch(e => {
        if (!abort.signal.aborted) throw e;
      });
    });
  program
    .command('digest')
    .description('Daily digest of the staging runs for a developer (new vs repeat findings, server side, TestingAgent issues; stored and shown in the dashboard; made each day at 10:00 Asia/Kathmandu by default). With --run: one prompt run\'s digest. With --days: the weekly signal digest instead')
    .option('--since <window>', 'Nightly digest window: 24h, 90m, 2d or an ISO time (at most 7 days)', '24h')
    .option('--environment <name>', 'Nightly digest: one environment by name (default: every staging environment)')
    .option('--days <n>', 'Weekly signal digest over n days (dismissed findings, flaky probes, slow engines, free-model health, coverage gaps)')
    .option('--run <promptRunId>', 'Print the stored run digest of one dashboard prompt run (made when all its jobs finish)')
    .option('--project <name>')
    .option('--json', 'Print JSON instead of Markdown')
    .option('--out <file>', 'Also write the output to a file')
    .action(async opts => {
      let body: string;
      if (opts.run !== undefined) {
        body = await adminGet(`/digests/run/${encodeURIComponent(String(opts.run))}${opts.json ? '' : '?format=markdown'}`);
      } else if (opts.days === undefined) {
        const r = await adminApi('/digests', {since: String(opts.since), trigger: 'cli', ...(opts.environment ? {environment: String(opts.environment)} : {}),
          ...(opts.project ? {project: String(opts.project)} : {})}, 'POST', 120_000);
        body = opts.json ? JSON.stringify(r.digest, null, 2) : r.markdown;
      } else {
        const query = `?days=${Number(opts.days)}${opts.project ? '&project=' + encodeURIComponent(opts.project) : ''}${opts.json ? '' : '&format=markdown'}`;
        body = await adminGet('/digest' + query);
      }
      if (opts.out) {
        fs.mkdirSync(path.dirname(path.resolve(opts.out)), {recursive: true});
        fs.writeFileSync(path.resolve(opts.out), body);
      }
      console.log(body);
    });
  const report = program.command('report').description('Engineering reports built from local incidents and evidence');
  report
    .command('dossier')
    .description('Write a self-contained HTML Bug Dossier and a SARIF 2.1.0 export for one project')
    .requiredOption('--project <name>')
    .option('--format <list>', 'Comma-separated: html, sarif, json', 'html,sarif')
    .option('--out <dir>', 'Output directory (default .state/reports/dossiers)')
    .action(async opts => {
      const out = path.resolve(opts.out ?? path.join(state, 'reports/dossiers'));
      fs.mkdirSync(out, {recursive: true, mode: 0o700});
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const written: Record<string, string> = {};
      for (const format of String(opts.format).split(',').map((f: string) => f.trim()).filter(Boolean)) {
        if (!['html', 'sarif', 'json'].includes(format)) throw Error('Unknown format ' + format);
        const body = await adminGet(`/projects/${encodeURIComponent(opts.project)}/dossier?format=${format}`);
        const file = path.join(out, `${opts.project}-${stamp}.${format === 'sarif' ? 'sarif.json' : format}`);
        fs.writeFileSync(file, body, {mode: 0o600});
        written[format] = file;
      }
      show(written);
    });
}

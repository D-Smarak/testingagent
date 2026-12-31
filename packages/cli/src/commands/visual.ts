import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {Command} from 'commander';
import {adminApi, adminToken, server} from '../api.ts';
import {root} from '../paths.ts';
import {approvedSchema, pictureName, webCompareSchema, type Approved} from '../../../contracts/src/index.ts';

/** Adds the pictures of a job to the approved ones. Another browser version starts a new list: old pictures cannot be compared with it. */
export function approve(known: Approved | undefined, browser: string, pictures: {name: string; sha256: string}[], job: string, at: string): Approved {
  return {browser, pictures: {...(known?.browser === browser ? known.pictures : {}), ...Object.fromEntries(pictures.map(p => [p.name, {sha256: p.sha256, job, at}]))}};
}

/** The pictures a job may have made: the declared pages (a result only names their pattern, `/orders/{id}`) at the widths it ran. */
export const pictureNames = (pages: string[], viewports: string[], only?: string[]) =>
  new Set(pages.filter(p => !only || only.includes(p)).flatMap(p => viewports.map(v => pictureName(v, p))));

export function register(program: Command) {
  program.command('visual').description('Approved pictures for visual regression testing')
    .command('approve').argument('<job>', 'A visual regression job whose pictures you have looked at')
    .description('Make the pictures of this job the approved ones, in the folder the target names (compare.visual.baselines)')
    .option('--pages <list>', 'Only these pages, comma separated, e.g. /,/cart')
    .action(async (id: string, opts: {pages?: string}) => {
      const job = await adminApi('/jobs/' + encodeURIComponent(id)), details = job.result?.details;
      if (job.engine !== 'web-compare' || details?.suite !== 'visual-regression' || !details.browser) throw Error('This is no finished visual regression job');
      const project = (await adminApi('/projects')).find((p: any) => p.id === job.project_id);
      const target = project?.config?.targets?.find((t: any) => t.id === details.target);
      const visual = webCompareSchema.parse(target?.compare ?? {}).visual;
      if (!visual) throw Error('The target of this job names no folder for approved pictures');
      const only = opts.pages?.split(',').map(p => p.trim());
      const wanted = (job.artifacts as any[]).filter(a => /^shot-[A-Za-z0-9-]+\.png$/.test(a.name));
      const allowed = pictureNames(visual.pages, [...new Set((job.result.assertions as any[]).map(a => a.probe.deviceProfile as string))], only);
      const dir = path.join(root, visual.baselines), list = path.join(dir, 'approved.json');
      fs.mkdirSync(dir, {recursive: true});
      const saved = [];
      for (const a of wanted.filter(a => allowed.has(a.name.slice('shot-'.length)))) {
        const r = await fetch(`${server}/api/v1/artifacts/${a.id}`, {headers: {Authorization: 'Bearer ' + adminToken()}, signal: AbortSignal.timeout(30_000)});
        if (!r.ok) throw Error(`Picture ${a.name}: HTTP ${r.status}`);
        const data = Buffer.from(await r.arrayBuffer()), sha256 = crypto.createHash('sha256').update(data).digest('hex');
        if (sha256 !== a.sha256) throw Error(`Picture ${a.name} was damaged on the way`);
        const name = a.name.slice('shot-'.length);
        fs.writeFileSync(path.join(dir, name), data);
        saved.push({name, sha256});
      }
      if (!saved.length) throw Error('No picture of this job fits');
      const known = fs.existsSync(list) ? approvedSchema.parse(JSON.parse(fs.readFileSync(list, 'utf8'))) : undefined;
      const next = approve(known, details.browser, saved, id, new Date().toISOString());
      fs.writeFileSync(list, JSON.stringify(next, null, 2) + '\n');
      for (const f of fs.readdirSync(dir)) if (f.endsWith('.png') && !next.pictures[f]) fs.rmSync(path.join(dir, f));
      console.log(`${saved.length} picture(s) approved in ${visual.baselines}; ${Object.keys(next.pictures).length} in all.`);
    });
}

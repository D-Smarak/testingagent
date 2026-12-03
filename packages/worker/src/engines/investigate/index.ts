import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {
  investigationInputSchema, investigationObservationSchema, investigationPlan, investigationRecipeSchema,
  investigationSubmissionSchema, isLoopbackHost, type EngineResult, type InvestigationObservation,
  type InvestigationProbe, type InvestigationReport,
} from '../../../../contracts/src/index.ts';
import {evidence, evidenceDir, logEvidence} from '../../runtime.ts';
import {TargetClient} from '../../shared/http-client.ts';
import {captureCorrelatedLogs} from '../../shared/logs.ts';
import {chat, modelSession, toolArgs} from '../../shared/model.ts';
import {cleanUntrusted, UNTRUSTED_RULE, untrustedSnippet} from '../../shared/untrusted.ts';
import {runNodeChild} from '../../runners/process-runner.ts';
import {tokens} from '../api/common.ts';
import {resolveRepo} from '../api/repos.ts';
import {recordObservation, verifyCitation, type Observed} from '../diagnose/grounding.ts';
import {JobMcp} from '../diagnose/mcp-client.ts';
import type {EngineContext} from '../types.ts';
import {evaluateOffline, metric, percentile, probeHttp, probeWebsocket} from './probes.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';

type ProbeResult = {raw: unknown; observations?: InvestigationObservation[]; reason?: string};
const PERF_CHILD = fileURLToPath(new URL('web-performance-child.ts', import.meta.url));
const REPORT = 'investigation-probes.json';
const SUBMIT = 'submit_investigation';

const units: Record<Extract<InvestigationObservation, {kind: 'metric'}>['unit'], string> = {
  ms: '(?:ms|milliseconds?)', bytes: 'bytes?', count: 'count',
  status: 'status', 'minor-units': 'minor[ -]units?', KiB: 'KiB', percent: '(?:%|percent)',
};
const regexLiteral = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Allow exact observations in prose when both the referenced value and its unit match. */
function claimText(raw: string, cited: InvestigationObservation[]) {
  let remaining = raw.replace(/\{\{([a-z0-9.-]+)\}\}/g, (original, id: string) =>
    cited.some(o => o.id === id) ? '' : original);
  if (/\{\{|\}\}/.test(remaining)) return undefined;
  for (const o of cited) {
    if (o.kind === 'source') remaining = remaining.replaceAll(`${o.repo}/${o.file}:${o.line}`, '').replaceAll('`' + o.quote + '`', '');
    else if (o.kind === 'log') remaining = remaining.replaceAll('`' + o.quote + '`', '');
    else {
      const value = regexLiteral(String(o.value));
      const countKind = o.unit === 'count' ? /\b(record|sample|request|frame)s?\b/i.exec(o.label)?.[1] : undefined;
      const unit = countKind ? `(?:count|${countKind}s?)` : units[o.unit];
      const form = o.unit === 'status' ? `(?:HTTP|status)[ \\t]+${value}` : `${value}[ \\t]*${unit}`;
      remaining = remaining.replace(new RegExp(`(?<![\\p{L}\\d.,+−-])${form}(?![\\p{L}\\d])`, 'giu'), '');
    }
  }
  if (/\d/.test(remaining)) return undefined;
  const expanded = raw.replace(/\{\{([a-z0-9.-]+)\}\}/g, (_, id: string) => {
    const observation = cited.find(o => o.id === id)!;
    return observation.kind === 'metric' ? `${observation.value} ${observation.unit}` : observation.kind === 'source'
      ? `${observation.repo}/${observation.file}:${observation.line}` : observation.quote;
  });
  const rendered = cleanUntrusted(expanded).trim();
  return rendered.length && rendered.length <= 500 ? rendered : undefined;
}

export function groundInvestigation(raw: unknown, observations: InvestigationObservation[]) {
  const parsed = investigationSubmissionSchema.safeParse(raw);
  if (!parsed.success) return {status: 'inconclusive' as const, claims: [], rejectedClaims: 0, synthesisReason: 'The model did not return the required structured answer'};
  const available = new Map(observations.map(o => [o.id, o]));
  const claims = parsed.data.claims.flatMap(claim => {
    if (new Set(claim.observationIds).size !== claim.observationIds.length || claim.observationIds.some(id => !available.has(id))) return [];
    const cited = claim.observationIds.map(id => available.get(id)!);
    const interpretation = claimText(claim.interpretation, cited);
    const verification = claimText(claim.verification, cited);
    const proposal = claim.proposal ? claimText(claim.proposal, cited) : undefined;
    return interpretation && verification && (!claim.proposal || proposal)
      ? [{...claim, interpretation, verification, ...(proposal ? {proposal} : {})}] : [];
  });
  const rejectedClaims = parsed.data.claims.length - claims.length;
  const status = !claims.length || parsed.data.verdict === 'inconclusive' ? 'inconclusive' : rejectedClaims ? 'partial' : parsed.data.verdict;
  return {status, claims, rejectedClaims, ...(rejectedClaims ? {synthesisReason: 'One or more claims referred to absent observations or contained unverified numbers'} : {})};
}

function sourceEvidence(probe: Extract<InvestigationProbe, {kind: 'source-read' | 'source-search'}>, result: string, repos: {id: string; root: string}[]) {
  const observed: Observed = new Map();
  const search = probe.kind === 'source-search';
  const args = search ? {repo: probe.repo, query: probe.query} : {repo: probe.repo, file: probe.file, startLine: probe.from, endLine: probe.to};
  recordObservation(observed, search ? 'search_code' : 'read_source', args, result, repos);
  const candidates = search
    ? [...result.matchAll(/^([a-z0-9-]+)\/(.+?):(\d+):(.+)$/gm)].map(([, repo, file, line, quote]) => ({repo, file, line: Number(line), quote: quote.trim()}))
    : [...result.matchAll(/^(\d+): (.+)$/gm)].map(([, line, quote]) => ({repo: probe.repo, file: probe.file, line: Number(line), quote: quote.trim()}));
  return candidates.flatMap((candidate, i) => {
    if (candidate.quote.length < 8 || candidate.quote.length > 500 || /\[REDACTED|(?:password|secret|credential|private[_ -]?key)\s*[:=]/i.test(candidate.quote)) return [];
    const value = {id: `${probe.id}.line-${i + 1}`, kind: 'source' as const, ...candidate};
    return investigationObservationSchema.safeParse(value).success &&
      verifyCitation({...candidate, role: 'context'}, repos, observed).ok ? [value] : [];
  }).slice(0, 12);
}

export async function investigate(job: any, signal?: AbortSignal, ctx: EngineContext = {},
  model: {open: typeof modelSession; send: typeof chat} = {open: modelSession, send: chat}): Promise<EngineResult> {
  const input = investigationInputSchema.parse(job.input);
  const recipes = z.array(investigationRecipeSchema).parse(job.project.investigations ?? []);
  const recipe = investigationPlan(recipes, input);
  if (!recipe) return {status: 'blocked', summary: 'No unambiguous reviewed investigation recipe matches this question', evidence: []};
  const env = job.environment;
  const origin = new URL(env?.config?.origin ?? 'about:blank');
  if (!isLoopbackKind(env?.kind) || !isLoopbackHost(origin.hostname) || !['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password)
    return {status: 'blocked', summary: 'Investigation requires a local loopback origin', evidence: []};
  const dir = evidenceDir(job.id);
  const repos: {id: string; root: string}[] = (job.project.repos ?? []).flatMap((r: {id: string}) => {
    try { return [{id: r.id, root: resolveRepo(job, r.id)}]; } catch { return []; }
  });
  const client = new TargetClient(origin.origin, job, {signal, guard: ctx.guard});
  let mcp: JobMcp | undefined;
  const checkpoint = path.join(dir, REPORT);
  const completed: (ProbeResult & {probe: InvestigationProbe; elapsedMs: number})[] = [];
  const report: InvestigationReport = {
    question: cleanUntrusted(input.question), recipe: recipe.id, status: 'blocked', probes: [], observations: [], claims: [],
    rejectedClaims: 0, boundaries: recipe.boundaries, references: recipe.references,
  };
  const save = () => {
    const tmp = checkpoint + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({recipe: recipe.id, correlationId: job.id, probes: completed}, null, 2), {mode: 0o600});
    fs.renameSync(tmp, checkpoint);
  };
  const roleTokens = new Map<string, string | undefined>();
  async function runProbe(probe: InvestigationProbe): Promise<ProbeResult> {
    switch (probe.kind) {
      case 'source-read':
      case 'source-search': {
        if (!mcp) {
          const contextFile = path.join(dir, 'investigation-context.json');
          fs.writeFileSync(contextFile, JSON.stringify({repos, writablePaths: []}), {mode: 0o600});
          mcp = new JobMcp(contextFile);
          await mcp.start();
        }
        const search = probe.kind === 'source-search';
        const result = search
          ? await mcp.call('search_code', {query: probe.query, repo: probe.repo, maxResults: 20})
          : await mcp.call('read_source', {repo: probe.repo, file: probe.file, startLine: probe.from, endLine: probe.to});
        const observations = result.isError ? [] : sourceEvidence(probe, result.text, repos);
        return {raw: observations, observations, reason: observations.length ? undefined : 'No readable source excerpt was verified'};
      }
      case 'http': {
        if (probe.role && !roleTokens.has(probe.role))
          roleTokens.set(probe.role, (await tokens(job, client, [probe.role])).tokens[probe.role]);
        const token = probe.role ? roleTokens.get(probe.role) : undefined;
        if (probe.role && !token) return {raw: [], reason: 'Synthetic account was unavailable or its sign-in failed'};
        const result = await probeHttp(probe, client, token, signal);
        const usable = result.raw.filter(r => r.status >= 200 && r.status < 300 && !r.truncated);
        const metricId = probe.id;
        const observations = [
          ...[...new Set(result.raw.map(r => r.status))].slice(0, 5).map((status, i) => metric(`${metricId}.status-${i + 1}`, 'Observed HTTP status', status, 'status')),
          metric(`${metricId}.samples`, 'Completed HTTP samples', result.raw.length, 'count'),
        ];
        if (usable.length) {
          observations.push(metric(`${metricId}.header-p50`, 'HTTP header arrival p50', percentile(usable.map(r => r.headerMs), .5), 'ms'),
            metric(`${metricId}.wall-p95`, 'HTTP full response p95', percentile(usable.map(r => r.ms), .95), 'ms'),
            metric(`${metricId}.bytes`, 'First successful decoded payload', usable[0].decodedBytes, 'bytes'));
          if (usable[0].records !== undefined) observations.push(metric(`${metricId}.records`, 'Records in first successful payload', usable[0].records, 'count'));
        }
        if (result.media) observations.push(metric(`${metricId}.media-status`, 'Local media range response status', result.media.status, 'status'),
          metric(`${metricId}.media-header`, 'Local media range header arrival', result.media.headerMs, 'ms'),
          metric(`${metricId}.media-wall`, 'Local media range full response', result.media.ms, 'ms'),
          metric(`${metricId}.media-bytes`, 'Local media range decoded bytes', result.media.decodedBytes, 'bytes'));
        return {...result, raw: {samples: result.raw, ...(result.media ? {media: result.media} : {})}, observations};
      }
      case 'websocket': {
        const result = await probeWebsocket(probe, job, origin.origin, client, signal, ctx.guard);
        const observations = result.raw.flatMap(r => (['initial', 'reconnect'] as const).flatMap(phase => {
          const sample = r[phase];
          const id = `${probe.id}.${r.role}-${phase}`;
          return [
            ...(sample.openedMs === null ? [] : [metric(id + '-open', `${r.role} ${phase} handshake`, sample.openedMs, 'ms')]),
            metric(id + '-hold', `${r.role} ${phase} time open`, sample.heldMs, 'ms'),
            metric(id + '-frames', `${r.role} ${phase} received application frames`, sample.frames, 'count'),
          ];
        }));
        return {...result, observations};
      }
      case 'websocket-history': {
        const entry = (job.investigationSocketHistory ?? []).find((row: any) => {
          const age = Date.now() - Date.parse(row.measuredAt);
          return row.scenario === probe.scenario && age >= 0 && age <= probe.maxAgeMinutes * 60_000;
        });
        if (!entry) return {raw: [], reason: 'No recent scenario result belongs to this project and environment'};
        const {id, scenario, measuredAt, status} = entry;
        const statNames = {
          senderHandshakeMs: 'Sender WS handshake', recipientHandshakeMs: 'Recipient WS handshake',
          senderHeartbeatMs: 'Sender application heartbeat', recipientHeartbeatMs: 'Recipient application heartbeat',
          senderAckMs: 'Message acknowledgement', recipientMessageMs: 'Recipient message arrival', deliveredMs: 'Sender delivery receipt',
          reconnectHandshakeMs: 'Recipient reconnect handshake', reconnectHeartbeatMs: 'Recipient heartbeat after reconnect',
        } as const;
        const duration = z.number().nonnegative().max(600_000);
        const stats = Object.entries(statNames).flatMap(([key, label]) => {
          const value = duration.safeParse(entry.stats?.[key]);
          return value.success ? [{key, label, value: value.data}] : [];
        });
        const eventSchema = z.object({peer: z.enum(['sender', 'recipient']), type: z.string().regex(/^[a-z_]{1,50}$/),
          status: z.enum(['sent', 'delivered', 'read', 'seen']).optional(), ms: duration});
        const events: unknown[] = Array.isArray(entry.trace) ? entry.trace.slice(0, 16) : [];
        const trace = events.flatMap(event => {
          const parsed = eventSchema.safeParse(event);
          return parsed.success ? [parsed.data] : [];
        });
        return {raw: {id, scenario, measuredAt, status, stats, trace}, observations: [
          ...stats.map((m, i) => metric(`${probe.id}.timing-${i + 1}`, m.label, m.value, 'ms')),
          ...trace.map((e, i) => metric(`${probe.id}.event-${i + 1}`, `${e.peer} ${e.type}${e.status ? ' (' + e.status + ')' : ''}`, e.ms, 'ms')),
        ], reason: status === 'passed' && trace.length ? undefined : 'Stored scenario had an incomplete delivery trace'};
      }
      case 'web-performance': {
        const spec = path.join(dir, `investigation-web-${probe.id}.json`);
        fs.writeFileSync(spec, JSON.stringify({origin: origin.origin, route: probe.route, viewport: probe.viewport, tls: env.config.tls?.allowSelfSigned, runId: job.id}), {mode: 0o600});
        const run = await runNodeChild(PERF_CHILD, [spec], {jobDir: dir, timeoutMs: 25000, signal, nodeArgs: ['--import', 'tsx']});
        if (run.code !== 0) return {raw: [], reason: 'Browser performance child did not return timings'};
        const raw = JSON.parse(run.stdout.trim());
        return {raw, observations: [
          metric(probe.id + '.http', 'Navigation response status', raw.status, 'status'),
          metric(probe.id + '.resources', 'Same-origin resource waterfall entries', raw.waterfall.length, 'count'),
          metric(probe.id + '.blocked', 'Read-only isolation blocked requests', raw.blockedRequests, 'count'),
          ...[['ttfbMs', 'Navigation TTFB'], ['loadMs', 'Navigation load'], ['totalBlockingMs', 'Total blocking time']].flatMap(([key, label], i) =>
            Number.isFinite(raw.vitals[key]) ? [metric(probe.id + '.time-' + i, label, raw.vitals[key], 'ms')] : []),
        ], reason: raw.status >= 200 && raw.status < 300 ? undefined : 'Navigation did not return a successful document'};
      }
      case 'offline': {
        const raw = evaluateOffline(probe);
        return {raw, observations: raw.map((r, i) => metric(`${probe.id}.case-${i + 1}`, `Offline fixture ${r.name}`, r.value, r.kind === 'basis-points' ? 'minor-units' : 'count')),
          reason: raw.every(r => r.matches) ? undefined : 'Offline cases did not match the supplied reference expectations'};
      }
      case 'android-profile': {
        const entry = (job.investigationProfiles ?? []).find((row: any) => {
          const age = Date.now() - Date.parse(row.measuredAt);
          return (!probe.profile || probe.profile === row.profile) && age >= 0 && age <= probe.maxAgeMinutes * 60_000;
        });
        if (!entry) return {raw: [], reason: 'No recent package-scoped AVD profile belongs to this project and environment'};
        const {id, profile, measuredAt, frames, status, buildP95Ms, rasterP95Ms, totalP95Ms, pssKiB, cpuPercent} = entry;
        const measures = [
          ['frames', 'Profile frames', frames, 'count'],
          ['build', 'Flutter frame build p95', buildP95Ms, 'ms'],
          ['raster', 'Flutter frame raster p95', rasterP95Ms, 'ms'],
          ['total', 'Flutter total frame p95', totalP95Ms, 'ms'],
          ['pss', 'Application proportional set size', pssKiB, 'KiB'],
          ['cpu', 'Application CPU sample', cpuPercent, 'percent'],
        ] as const;
        return {raw: {id, profile, measuredAt, status},
          observations: measures.flatMap(([key, label, value, unit]) => Number.isFinite(value) ? [metric(probe.id + '.' + key, label, value, unit)] : []),
          reason: status === 'passed' ? undefined : 'Stored profile was incomplete'};
      }
      case 'history': {
        const selected = (job.investigationHistory ?? {})[probe.surface ?? 'all'];
        return selected ? {raw: selected, observations: [
          metric(probe.id + '.findings', 'Open incidents on selected surface', selected.open, 'count'),
          metric(probe.id + '.diagnoses', 'Open incidents with a grounded diagnosis', selected.diagnosed, 'count'),
          metric(probe.id + '.locations', 'Recorded visited locations', selected.visited, 'count'),
        ]} : {raw: [], reason: 'No project-scoped history was supplied with the lease'};
      }
    }
  }
  try {
    for (const probe of recipe.probes) {
      ctx.guard?.assertValid();
      signal?.throwIfAborted();
      const started = performance.now();
      let result: ProbeResult;
      try { result = await runProbe(probe); }
      catch {
        signal?.throwIfAborted();
        ctx.guard?.assertValid();
        result = {raw: [], reason: 'Probe could not complete inside its execution boundary'};
      }
      completed.push({...result, probe, elapsedMs: Math.round(performance.now() - started)});
      report.probes.push({id: probe.id, kind: probe.kind, status: result.reason ? 'blocked' : 'measured', reason: result.reason});
      report.observations.push(...(result.observations ?? []));
      save();
    }
  } finally {
    mcp?.close();
    await client.close();
  }

  const items = [await evidence(checkpoint)];
  if (recipe.probes.some(p => ['http', 'websocket', 'web-performance'].includes(p.kind))) {
    const logs = await captureCorrelatedLogs(env, job.id, dir, {since: '15m', maxLines: 40}).catch(() => undefined);
    const lines = logs ? fs.readFileSync(logs.file, 'utf8').split('\n').filter(Boolean) : [];
    if (logs && lines.length) {
      items.push(await evidence(logs.file));
      for (const [i, line] of lines.slice(0, 6).entries())
        if (line.length >= 8 && line.length <= 500) report.observations.push({id: `correlated.log-${i + 1}`, kind: 'log', quote: line});
    }
    report.observations.push(metric('correlated.lines', 'Captured lines containing the run marker', lines.length, 'count'));
  }
  if (input.deterministicOnly) report.synthesisReason = 'Deterministic evidence only. Model synthesis was disabled for this run';
  else if (!report.probes.some(p => p.status === 'measured')) report.synthesisReason = 'No probe completed successfully';
  else {
    try {
      ctx.guard?.assertValid();
      const session = await model.open(job);
      const observations: InvestigationObservation[] = [];
      const promptData = {question: report.question, observations, boundaries: report.boundaries, probeStatuses: report.probes};
      for (const observation of report.observations.slice(0, 180)) {
        observations.push(observation);
        if (JSON.stringify(promptData).length > 40_000) observations.pop();
      }
      const {$schema: _dialect, ...parameters} = z.toJSONSchema(investigationSubmissionSchema);
      const result = await model.send(session, {
        model: 'tier:deep', max_tokens: 2300,
        tools: [{type: 'function', function: {name: SUBMIT, description: 'Ground an interpretation in the supplied observation IDs.', parameters}}],
        tool_choice: {type: 'function', function: {name: SUBMIT}},
        messages: [
          {role: 'system', content: 'Use the observations to answer the question. In observationIds list the exact supplied IDs. In prose place {{observation-id}} where a verified source, log line or number belongs. Use the literal supplied ID inside the braces and include it in observationIds. Avoid typing additional numbers, even in a proposed test. Label causal explanations as hypotheses. State a verification step and respect probe boundaries. ' + UNTRUSTED_RULE},
          {role: 'user', content: untrustedSnippet(JSON.stringify(promptData), 'investigation', 50_000)},
        ],
      }, {signal, timeoutMs: 90_000});
      if (!result.ok) report.synthesisReason = result.status ? `The free-model gateway returned HTTP ${result.status}` : 'The free-model gateway timed out or was unreachable';
      else {
        report.model = result.servedBy;
        Object.assign(report, groundInvestigation(toolArgs(result.message, SUBMIT), observations));
        if (report.status === 'answered' && (report.boundaries.length || report.probes.some(p => p.status === 'blocked'))) report.status = 'partial';
      }
    } catch {
      report.synthesisReason = 'Synthesis was interrupted after deterministic evidence was recorded';
    }
  }
  items.push(await logEvidence(dir, 'investigation-report.json', JSON.stringify(report, null, 2)));
  return {status: report.status === 'answered' ? 'passed' : 'blocked',
    summary: `Investigation ${report.status}: ${report.probes.filter(p => p.status === 'measured').length}/${report.probes.length} probes completed`,
    evidence: items, details: {investigation: report}};
}

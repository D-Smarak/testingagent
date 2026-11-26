/**
 * Structured "Copy for Agent" Markdown builders and clipboard/download helpers.
 * Produces clean, grounded, immediately actionable prompts for coding agents (Claude Code, Codex, Cursor, Antigravity)
 * without dumping noisy raw JSON blobs.
 */
import type {AlignedReplayStep} from '../../../packages/contracts/src/replay-align.ts';
import {humanEngine, humanSurface} from './api.ts';

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function downloadText(content: string, filename: string, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], {type: mime});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/** Builds a clean, self-contained coding-agent prompt for fixing a single incident. */
export function buildIncidentAgentPrompt(incident: any, projectName?: string): string {
  const lines: string[] = [];
  const sev = incident?.severity ?? 'P2';
  const title = incident?.title ?? `Incident ${incident?.id ?? ''}`;
  lines.push(`# Fix Verified Bug [${sev}]: ${title}`);
  lines.push('');
  lines.push('## Summary');
  if (projectName) lines.push(`- **Project:** \`${projectName}\``);
  lines.push(`- **Incident ID:** \`${incident?.id ?? 'unknown'}\``);
  lines.push(`- **Severity / Status:** \`${sev}\` / \`${incident?.status ?? 'detected'}\``);
  lines.push(`- **Surface:** ${humanSurface(incident?.surface)} (\`${incident?.surface ?? 'unknown'}\`)`);
  if (incident?.location) lines.push(`- **Screen / Endpoint:** \`${incident.location}\``);
  if (incident?.device_profile || incident?.deviceProfile) {
    lines.push(`- **Device Profile:** \`${incident.device_profile ?? incident.deviceProfile}\``);
  }
  if (incident?.defect_class || incident?.defectClass) {
    lines.push(`- **Defect Type:** \`${incident.defect_class ?? incident.defectClass}\``);
  }
  if (incident?.occurrence_count ?? incident?.occurrences) {
    lines.push(`- **Observed:** ${incident.occurrence_count ?? incident.occurrences} time(s)`);
  }
  const jobId = incident?.last_job_id ?? incident?.job_id ?? incident?.correlationId;
  if (jobId) lines.push(`- **Evidence Run ID:** \`${jobId}\``);

  const diag = Array.isArray(incident?.diagnoses) ? incident.diagnoses[0] : incident?.diagnosis;
  if (diag) {
    lines.push('');
    lines.push(`## Root-Cause Diagnosis (${diag.status ?? 'recorded'}${diag.confidence ? `, confidence: ${diag.confidence}` : ''})`);
    if (diag.summary) lines.push(diag.summary);
    if (diag.rootCause) {
      lines.push('');
      lines.push('**Root Cause:**');
      lines.push(diag.rootCause);
    }
    if (diag.suggestedFix) {
      lines.push('');
      lines.push('**Suggested Fix:**');
      lines.push(diag.suggestedFix);
    }
    if (Array.isArray(diag.citations) && diag.citations.length) {
      lines.push('');
      lines.push('### Verified Source Citations');
      for (const c of diag.citations) {
        lines.push(`- \`${c.repo ? c.repo + '/' : ''}${c.file}:${c.line}\`${c.role ? ` (${c.role})` : ''}${c.quote ? ` — \`${c.quote}\`` : ''}`);
      }
    }
    if (Array.isArray(diag.logQuotes) && diag.logQuotes.length) {
      lines.push('');
      lines.push('### Correlated Log Evidence');
      for (const q of diag.logQuotes.slice(0, 6)) lines.push(`- \`${q}\``);
    }
  } else if (incident?.sourceJob?.summary || incident?.lastRunSummary) {
    lines.push('');
    lines.push('## Observed Run Summary');
    lines.push(incident.sourceJob?.summary || incident.lastRunSummary);
  }

  const card = Array.isArray(incident?.decisionCards) ? incident.decisionCards[0] : null;
  if (card?.minimal_steps?.length) {
    lines.push('');
    lines.push('## Minimal Reproduction Steps');
    card.minimal_steps.forEach((s: string, i: number) => lines.push(`${i + 1}. ${s}`));
  }

  if (incident?.primaryScreenshot?.name) {
    lines.push('');
    lines.push(`## Visual Evidence`);
    lines.push(`- Screenshot artifact: \`${incident.primaryScreenshot.name}\` (\`${location.origin}${incident.primaryScreenshot.url}\`)`);
  }

  lines.push('');
  lines.push('## Verification');
  if (incident?.reproduction?.command) {
    lines.push(`1. Reproduce before patching: \`${incident.reproduction.command}\``);
  } else if (jobId) {
    lines.push(`1. Inspect full run evidence via TestingAgent MCP (\`ta_get_open_bugs\` / \`ta_reproduce_incident\`) or replay job \`${jobId}\`.`);
  }
  lines.push('2. Fix the root cause without weakening existing tests or business-rule checks.');
  lines.push('3. Re-run targeted verification (`ta_verify_change` or `ta_reproduce_incident`) and confirm the incident auto-closes.');

  return lines.join('\n');
}

/** Builds a crisp coding-agent brief for a single Replay Studio step. */
export function buildStepAgentPrompt(step: AlignedReplayStep, replay: any): string {
  const lines: string[] = [];
  const jobId = replay?.job?.id ?? '';
  lines.push(`# Replay Step #${step.stepNumber} — ${step.plainTitle}`);
  lines.push('');
  lines.push(`- **Run:** \`${jobId}\` (${humanEngine(replay?.job?.engine)})`);
  lines.push(`- **Transition:** \`${step.fromRoute}\` → \`${step.toRoute}\`${step.routeChanged ? '' : ' (same screen)'}`);
  lines.push(`- **What happened:** ${step.plainSummary}`);
  if (step.reason) lines.push(`- **Reason:** ${step.reason}`);
  if (step.tapMarker) {
    lines.push(`- **Interaction coordinates:** (${step.tapMarker.x}, ${step.tapMarker.y}) [${step.tapMarker.xPct}%, ${step.tapMarker.yPct}%]`);
  }
  if (step.beforeShot) lines.push(`- **Before screenshot:** \`${step.beforeShot.artifact.name}\` (${step.beforeShot.label})`);
  if (step.afterShot) lines.push(`- **After screenshot:** \`${step.afterShot.artifact.name}\` (${step.afterShot.label})`);
  if (step.defects.length) {
    lines.push('');
    lines.push('## Issues Observed on This Step / Screen');
    for (const d of step.defects) {
      lines.push(`- **[${d.severity}] ${d.title}**${d.detail ? `: ${d.detail}` : ''}${d.incidentId ? ` (incident \`${d.incidentId}\`)` : ''}`);
    }
  }
  return lines.join('\n');
}

/** Builds a clean coding-agent brief for a full test run (works for mobile, web, ux-review, api, diagnose). */
export function buildRunAgentPrompt(run: any, alignedSteps?: AlignedReplayStep[], runDefects?: any[]): string {
  const job = run?.job ?? run;
  const lines: string[] = [];
  lines.push(`# Test Run Brief — ${humanEngine(job?.engine)} (\`${String(job?.id ?? '').slice(0, 8)}\`)`);
  lines.push('');
  lines.push(`- **Run ID:** \`${job?.id ?? ''}\``);
  lines.push(`- **Engine / Status:** \`${job?.engine ?? 'unknown'}\` / \`${job?.status ?? 'unknown'}\``);
  if (job?.device_id ?? job?.deviceId) lines.push(`- **Device:** \`${job.device_id ?? job.deviceId}\``);
  if (job?.result?.summary) lines.push(`- **Summary:** ${job.result.summary}`);

  const linkedIncidents: any[] = Array.isArray(run?.incidents) ? run.incidents : [];
  if (linkedIncidents.length) {
    lines.push('');
    lines.push(`## Linked Open / Detected Issues (${linkedIncidents.length})`);
    for (const inc of linkedIncidents.slice(0, 20)) {
      lines.push(`- **[${inc.severity ?? 'P2'}]** ${inc.title} (\`${inc.location ?? inc.surface ?? ''}\`, id \`${inc.id}\`)`);
    }
  }

  const failedAssertions = (Array.isArray(run?.assertions) ? run.assertions : []).filter((a: any) => a.status === 'failed');
  if (failedAssertions.length && !linkedIncidents.length) {
    lines.push('');
    lines.push(`## Failed Assertions (${failedAssertions.length})`);
    for (const a of failedAssertions.slice(0, 20)) {
      const p = a.details?.probe ?? {};
      lines.push(`- \`${p.defectClass ?? 'failed'}\` on \`${p.location ?? 'unknown'}\` (${p.surface ?? ''})${a.details?.incidentId ? ` → incident \`${a.details.incidentId}\`` : ''}`);
    }
  }

  const reviews: any[] = Array.isArray(job?.result?.details?.reviews) ? job.result.details.reviews : [];
  const confirmedUx = reviews.flatMap(r => (Array.isArray(r.confirmed) ? r.confirmed : []));
  if (confirmedUx.length) {
    lines.push('');
    lines.push(`## Confirmed Visual UX Findings (${confirmedUx.length})`);
    for (const f of confirmedUx) {
      lines.push(`- **[${f.severity ?? 'P2'} · ${f.defectClass ?? 'ux'}]** ${f.observed}${f.whyBroken ? ` — *Impact:* ${f.whyBroken}` : ''}`);
    }
  }

  if (runDefects?.length) {
    lines.push('');
    lines.push('## Run-Level / Backend Check Failures');
    for (const d of runDefects.slice(0, 15)) {
      lines.push(`- **[${d.severity}]** ${d.title}${d.detail ? ` — ${d.detail}` : ''}`);
    }
  }

  if (alignedSteps?.length) {
    const issueSteps = alignedSteps.filter(s => s.defects.length > 0).slice(0, 10);
    if (issueSteps.length) {
      lines.push('');
      lines.push('## Key Failing Steps');
      for (const s of issueSteps) {
        lines.push(`- Step #${s.stepNumber}: ${s.plainSummary} (${s.defects.map(d => d.title).join('; ')})`);
      }
    }
  }

  lines.push('');
  lines.push('## Next Action');
  lines.push(`Use \`testingagent reproduce ${job?.id ?? '<job-id>'} --wait\` or TestingAgent MCP (\`ta_verify_change\`) to verify fixes against the local stack.`);
  return lines.join('\n');
}

/** Builds a filtered Markdown prompt from Dossier incidents for clean copy-paste into any coding agent. */
export function buildFilteredDossierPrompt(projectName: string, incidents: any[], opts?: {severities?: string[]; surface?: string}): string {
  const lines: string[] = [];
  lines.push(`# Coding-Agent Fix Brief — ${projectName}`);
  lines.push('');
  const scopeParts: string[] = [];
  if (opts?.severities?.length) scopeParts.push(`Severities: ${opts.severities.join(', ')}`);
  if (opts?.surface && opts.surface !== 'all') scopeParts.push(`Surface: ${opts.surface}`);
  lines.push(`- **Generated:** ${new Date().toISOString()}`);
  lines.push(`- **Included Issues:** ${incidents.length}${scopeParts.length ? ` (${scopeParts.join(' · ')})` : ''}`);
  lines.push('');

  for (const inc of incidents) {
    lines.push(`## [${inc.severity ?? 'P2'}] ${inc.title}`);
    lines.push(`- **ID:** \`${inc.id}\` · **Surface:** \`${inc.surface}\` · **Location:** \`${inc.location}\` · **Seen:** ${inc.occurrences ?? inc.occurrence_count ?? 1}×`);
    if (inc.diagnosis?.summary) lines.push(`- **Diagnosis (${inc.diagnosis.status}):** ${inc.diagnosis.summary}`);
    if (inc.diagnosis?.rootCause) lines.push(`- **Root Cause:** ${inc.diagnosis.rootCause}`);
    if (inc.diagnosis?.suggestedFix) lines.push(`- **Suggested Fix:** ${inc.diagnosis.suggestedFix}`);
    if (inc.diagnosis?.citations?.length) {
      lines.push(`- **Code Citations:** ${inc.diagnosis.citations.map((c: any) => `\`${c.repo ? c.repo + '/' : ''}${c.file}:${c.line}\``).join(', ')}`);
    }
    if (inc.reproduction?.command) lines.push(`- **Reproduce:** \`${inc.reproduction.command}\``);
    lines.push('');
  }
  return lines.join('\n');
}

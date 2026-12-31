import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import {GetObjectCommand, type S3Client} from '@aws-sdk/client-s3';
import {
  alignReplaySteps,
  apiCoverageInputSchema,
  brdRuleInputSchema,
  buildExploreStatechart,
  routeToShotSlug,
  type BrdRuleInput,
} from '../../../../packages/contracts/src/index.ts';
import {redact, root} from '../config.ts';
import {transaction} from '../auth/guards.ts';
import {setting} from '../db/settings.ts';
import {audit} from './audit.ts';
import {fingerprintFor, probeKeyFor} from './incidents.ts';
import {createJob} from './job-create.ts';

type Q = pg.Pool | pg.PoolClient;

export type KanbanStage = 'needs_decision' | 'triage' | 'in_fix' | 'resolved';
export const KANBAN_STAGES: readonly KanbanStage[] = ['needs_decision', 'triage', 'in_fix', 'resolved'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROMOTED_FILENAME_RE = /^[a-z0-9][a-z0-9._-]{1,80}\.(?:ya?ml|dart)$/;
const SEVERITY_ORDER = ['P0', 'P1', 'P2', 'P3'] as const;
const VALID_BRD_SURFACES = new Set(['android', 'flutter', 'api', 'web', 'websocket', 'infra']);

function httpError(message: string, statusCode: number, code?: string) {
  return Object.assign(new Error(message), {statusCode, ...(code ? {code} : {})});
}

function assertUuid(value: unknown, label = 'id'): string {
  const s = String(value ?? '');
  if (!UUID_RE.test(s)) throw httpError(`Invalid ${label}`, 400);
  return s;
}

function titleCaseSlug(slug: string): string {
  return slug
    .replace(/[-_]+/g, ' ')
    .replace(/\b[a-z]/g, c => c.toUpperCase())
    .trim()
    .slice(0, 180);
}

function sanitizeSlug(raw: string, fallback: string, maxLen = 60): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_.]+$/g, '')
    .slice(0, maxLen);
  return cleaned.length >= 2 ? cleaned : fallback;
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Resolve a project by unique name (or UUID) or throw 404. */
export async function resolveProject(db: Q, nameOrId: string) {
  const key = String(nameOrId ?? '').trim();
  if (!key) throw httpError('Project name required', 400);
  const r = UUID_RE.test(key)
    ? await db.query('SELECT * FROM projects WHERE id=$1 OR name=$2 LIMIT 1', [key, key])
    : await db.query('SELECT * FROM projects WHERE name=$1 LIMIT 1', [key]);
  const project = r.rows[0];
  if (!project) throw httpError('Unknown project', 404);
  return project;
}

/**
 * Idempotently seed BRD rules declared in project manifest `invariants` and Flutter
 * `explorer.oracles` (carrying a `brdCitation`) into `brd_rules` with `source='manifest'`.
 */
export async function syncManifestBrdRules(
  db: Q,
  projectId: string,
  config: any,
  opts: {force?: boolean} = {},
): Promise<{seeded: number}> {
  if (!opts.force) {
    const existing = await db.query("SELECT 1 FROM brd_rules WHERE project_id=$1 AND source='manifest' LIMIT 1", [projectId]);
    if (existing.rowCount) return {seeded: 0};
  }

  const candidates: {
    ruleKey: string;
    title: string;
    category: string;
    requirement: string;
    citation: string | null;
    oracleId: string | null;
    surface: string;
    metadata: Record<string, unknown>;
  }[] = [];

  for (const inv of Array.isArray(config?.invariants) ? config.invariants : []) {
    if (typeof inv?.id !== 'string' || typeof inv?.statement !== 'string') continue;
    const ruleKey = inv.id.slice(0, 60);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,60}$/.test(ruleKey)) continue;
    const rawSurface = Array.isArray(inv.surfaces) ? inv.surfaces.find((s: string) => VALID_BRD_SURFACES.has(s)) : undefined;
    candidates.push({
      ruleKey,
      title: titleCaseSlug(inv.id) || inv.statement.slice(0, 120),
      category: 'invariant',
      requirement: inv.statement.slice(0, 1200),
      citation: 'manifest:invariants',
      oracleId: null,
      surface: rawSurface ?? 'api',
      metadata: {
        from: 'invariant',
        severity: inv.severity ?? 'P1',
        surfaces: Array.isArray(inv.surfaces) ? inv.surfaces : [],
      },
    });
  }

  for (const target of Array.isArray(config?.targets) ? config.targets : []) {
    if (target?.kind !== 'flutter' || !Array.isArray(target?.explorer?.oracles)) continue;
    for (const oracle of target.explorer.oracles) {
      if (typeof oracle?.id !== 'string' || typeof oracle?.brdCitation !== 'string' || !oracle.brdCitation.trim()) continue;
      const ruleKey = oracle.id.slice(0, 60);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,60}$/.test(ruleKey)) continue;
      const surface =
        oracle.kind === 'vat-discount-check' || oracle.kind === 'stock-zero-check' || oracle.kind === 'api-state-check'
          ? 'api'
          : 'android';
      const title = typeof oracle.title === 'string' && oracle.title.trim()
        ? oracle.title.trim().slice(0, 200)
        : (titleCaseSlug(oracle.id) || oracle.brdCitation.slice(0, 180));
      const requirement = typeof oracle.title === 'string' && oracle.title.trim()
        ? `${oracle.title.trim()} (${oracle.brdCitation.trim()})`.slice(0, 1200)
        : oracle.brdCitation.trim().slice(0, 1200);
      candidates.push({
        ruleKey,
        title,
        category: String(oracle.kind ?? 'oracle').slice(0, 60),
        requirement,
        citation: oracle.brdCitation.trim().slice(0, 260),
        oracleId: oracle.id.slice(0, 80),
        surface,
        metadata: {
          from: 'explorer-oracle',
          targetId: target.id ?? null,
          oracleKind: oracle.kind ?? null,
          routePattern: oracle.routePattern ?? null,
          defectClass: oracle.defectClass ?? null,
          ambiguous: oracle.ambiguous === true,
        },
      });
    }
  }

  let seeded = 0;
  for (const item of candidates) {
    const res = await db.query(
      `INSERT INTO brd_rules(id, project_id, rule_key, title, category, requirement, citation, oracle_id, surface, source, active, metadata)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'manifest',true,$10::jsonb)
       ON CONFLICT (project_id, rule_key) DO UPDATE SET
         title = CASE WHEN brd_rules.source = 'manifest' THEN excluded.title ELSE brd_rules.title END,
         category = CASE WHEN brd_rules.source = 'manifest' THEN excluded.category ELSE brd_rules.category END,
         requirement = CASE WHEN brd_rules.source = 'manifest' THEN excluded.requirement ELSE brd_rules.requirement END,
         citation = CASE WHEN brd_rules.source = 'manifest' THEN excluded.citation ELSE brd_rules.citation END,
         oracle_id = CASE WHEN brd_rules.source = 'manifest' THEN excluded.oracle_id ELSE brd_rules.oracle_id END,
         surface = CASE WHEN brd_rules.source = 'manifest' THEN excluded.surface ELSE brd_rules.surface END,
         metadata = CASE WHEN brd_rules.source = 'manifest' THEN excluded.metadata ELSE brd_rules.metadata END,
         updated_at = now()`,
      [
        crypto.randomUUID(),
        projectId,
        item.ruleKey,
        item.title,
        item.category,
        item.requirement,
        item.citation,
        item.oracleId,
        item.surface,
        JSON.stringify(item.metadata),
      ],
    );
    seeded += res.rowCount ?? 0;
  }
  return {seeded};
}

/** Create or update a BRD rule for a project. */
export async function createBrdRule(db: Q, projectId: string, body: unknown) {
  const input: BrdRuleInput & {active?: boolean} = brdRuleInputSchema.parse(body);
  const active = typeof (body as any)?.active === 'boolean' ? (body as any).active : true;
  const row = (
    await db.query(
      `INSERT INTO brd_rules(id, project_id, rule_key, title, category, requirement, citation, oracle_id, surface, source, active, metadata)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
       ON CONFLICT (project_id, rule_key) DO UPDATE SET
         title = excluded.title,
         category = excluded.category,
         requirement = excluded.requirement,
         citation = excluded.citation,
         oracle_id = excluded.oracle_id,
         surface = excluded.surface,
         source = excluded.source,
         active = excluded.active,
         metadata = excluded.metadata,
         updated_at = now()
       RETURNING *`,
      [
        crypto.randomUUID(),
        projectId,
        input.ruleKey,
        input.title,
        input.category,
        input.requirement,
        input.citation ?? null,
        input.oracleId ?? null,
        input.surface,
        input.source,
        active,
        JSON.stringify(input.metadata ?? {}),
      ],
    )
  ).rows[0];
  await audit(db, 'admin', 'brd.upsert', row.id, {projectId, ruleKey: row.rule_key, source: row.source});
  return row;
}

/** Unified 4-column Kanban workflow board combining incidents, decision cards, and quarantined tests. */
export async function getKanbanBoard(db: Q, projectId: string) {
  const [incRes, cardRes, testRes] = await Promise.all([
    db.query(
      `SELECT id, project_id, environment_id, job_id, last_job_id, title, status, kanban_stage,
              severity, surface, location, device_profile, defect_class, occurrence_count,
              first_seen_at, last_seen_at, created_at, updated_at
       FROM incidents
       WHERE project_id=$1
       ORDER BY status IN ('resolved','dismissed'), updated_at DESC
       LIMIT 1000`,
      [projectId],
    ),
    db.query(
      `SELECT id, project_id, environment_id, job_id, card_key, title, route, state_id,
              summary, minimal_steps, screenshot_ref, api_observation, brd_citation, choices,
              status, selected_choice, owner_note, created_rule_id, created_incident_id,
              answered_at, created_at, updated_at
       FROM decision_cards
       WHERE project_id=$1
       ORDER BY updated_at DESC
       LIMIT 200`,
      [projectId],
    ),
    db.query(
      `SELECT id, project_id, environment_id, job_id, test_key, name, kind, format,
              device_profile, requires_auth, steps_count, original_steps, shrink_trials,
              replay_trials, replay_passed, replay_runs, status, promoted_path,
              reviewer_note, reviewed_at, created_at, updated_at
       FROM quarantined_tests
       WHERE project_id=$1
       ORDER BY updated_at DESC
       LIMIT 200`,
      [projectId],
    ),
  ]);

  // Batch-load image artifacts for decision cards and visual incidents so Kanban cards show inline screenshots (zero N+1).
  const jobIdsForShots = [
    ...new Set([
      ...cardRes.rows.map(c => c.job_id).filter(Boolean),
      ...incRes.rows.map(i => i.last_job_id ?? i.job_id).filter(Boolean),
    ]),
  ];
  const shotRows = jobIdsForShots.length
    ? (
      await db.query(
        `SELECT id, job_id, name, mime FROM artifacts
         WHERE job_id = ANY($1::uuid[]) AND status='available'
           AND (mime LIKE 'image/%' OR name ~* '\\.(png|jpe?g|webp)$')
         ORDER BY created_at`,
        [jobIdsForShots],
      )
    ).rows
    : [];
  const shotsByJob = new Map<string, {id: string; name: string}[]>();
  for (const s of shotRows) {
    const list = shotsByJob.get(s.job_id) ?? [];
    list.push({id: s.id, name: String(s.name ?? '')});
    shotsByJob.set(s.job_id, list);
  }
  const pickShotForIncident = (inc: any): string | null => {
    const jid = inc.last_job_id ?? inc.job_id;
    const list = jid ? shotsByJob.get(jid) : undefined;
    if (!list?.length || !['android', 'flutter', 'web'].includes(String(inc.surface ?? ''))) return null;
    const slug = routeToShotSlug(inc.location);
    const matches = list.filter(a => a.name.toLowerCase().includes(slug));
    if (!matches.length) return null;
    const isUx = String(inc.defect_class ?? '').startsWith('ux-');
    const chosen = (isUx ? matches.find(a => a.name.toLowerCase().startsWith('ux-')) : undefined) ?? matches[0];
    return chosen ? `/api/v1/artifacts/${chosen.id}` : null;
  };
  const pickShotForCard = (card: any): string | null => {
    const list = card.job_id ? shotsByJob.get(card.job_id) : undefined;
    if (!list?.length) return null;
    if (card.screenshot_ref) {
      const exact = list.find(a => a.name === card.screenshot_ref);
      if (exact) return `/api/v1/artifacts/${exact.id}`;
    }
    if (card.route) {
      const slug = routeToShotSlug(card.route);
      const hit = list.find(a => a.name.toLowerCase().includes(slug));
      if (hit) return `/api/v1/artifacts/${hit.id}`;
    }
    return null;
  };

  const columns: Record<KanbanStage, any[]> = {
    needs_decision: [],
    triage: [],
    in_fix: [],
    resolved: [],
  };

  for (const inc of incRes.rows) {
    let stage: KanbanStage = KANBAN_STAGES.includes(inc.kanban_stage) ? inc.kanban_stage : 'triage';
    if (inc.status === 'resolved' || inc.status === 'dismissed') stage = 'resolved';
    else if (stage === 'resolved') stage = 'triage';
    const safeTitle = redact(String(inc.title ?? ''));
    const screenshotUrl = pickShotForIncident(inc);
    const safeInc = {...inc, title: safeTitle, kanban_stage: stage, screenshotUrl};
    columns[stage].push({
      itemType: 'incident',
      id: inc.id,
      stage,
      title: safeTitle,
      status: inc.status,
      severity: inc.severity ?? 'P2',
      surface: inc.surface ?? 'legacy',
      location: inc.location ?? null,
      screenshotUrl,
      updatedAt: new Date(inc.updated_at).toISOString(),
      data: safeInc,
    });
  }

  for (const card of cardRes.rows) {
    const stage: KanbanStage = card.status === 'file-bug' || card.status === 'accept-rule' ? 'resolved' : 'needs_decision';
    const safeTitle = redact(String(card.title ?? ''));
    const screenshotUrl = pickShotForCard(card);
    const safeCard = {
      ...card,
      title: safeTitle,
      summary: redact(String(card.summary ?? '')),
      brd_citation: redact(String(card.brd_citation ?? '')),
      owner_note: card.owner_note ? redact(String(card.owner_note)) : null,
      minimal_steps: Array.isArray(card.minimal_steps) ? card.minimal_steps.map((s: unknown) => redact(String(s))) : [],
      screenshotUrl,
    };
    columns[stage].push({
      itemType: 'decision_card',
      id: card.id,
      stage,
      title: safeTitle,
      status: card.status,
      severity: null,
      surface: card.api_observation ? 'api' : 'android',
      location: card.route ?? null,
      screenshotUrl,
      updatedAt: new Date(card.updated_at).toISOString(),
      data: safeCard,
    });
  }

  for (const t of testRes.rows) {
    const stage: KanbanStage =
      t.status === 'promoted' || t.status === 'rejected'
        ? 'resolved'
        : t.status === 'verifying' || t.status === 'verified'
          ? 'in_fix'
          : 'triage';
    const safeName = redact(String(t.name ?? ''));
    const safeTest = {...t, name: safeName, reviewer_note: t.reviewer_note ? redact(String(t.reviewer_note)) : null};
    columns[stage].push({
      itemType: 'quarantined_test',
      id: t.id,
      stage,
      title: safeName,
      status: t.status,
      severity: null,
      surface: t.format === 'flutter-dart' ? 'flutter' : 'android',
      location: t.promoted_path ?? t.test_key,
      updatedAt: new Date(t.updated_at).toISOString(),
      data: safeTest,
    });
  }

  for (const stage of KANBAN_STAGES) {
    columns[stage].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  return {
    columns,
    counts: {
      needs_decision: columns.needs_decision.length,
      triage: columns.triage.length,
      in_fix: columns.in_fix.length,
      resolved: columns.resolved.length,
      total: incRes.rows.length + cardRes.rows.length + testRes.rows.length,
      byType: {
        incidents: incRes.rows.length,
        decisionCards: cardRes.rows.length,
        quarantinedTests: testRes.rows.length,
      },
    },
  };
}

/** Move an incident across Kanban workflow stages, syncing resolved status cleanly and recording audit log. */
export async function moveIncidentKanban(db: Q, incidentId: string, stage: string) {
  const id = assertUuid(incidentId, 'incident id');
  if (!KANBAN_STAGES.includes(stage as KanbanStage)) {
    throw httpError(`Invalid kanban stage "${stage}"; expected one of: ${KANBAN_STAGES.join(', ')}`, 400);
  }
  const existing = (await db.query('SELECT * FROM incidents WHERE id=$1', [id])).rows[0];
  if (!existing) throw httpError('Unknown incident', 404);

  let updated;
  if (stage === 'resolved' && existing.status !== 'resolved' && existing.status !== 'dismissed') {
    updated = (
      await db.query(
        `UPDATE incidents
         SET kanban_stage=$2, status='resolved',
             resolution=COALESCE(resolution,'{}'::jsonb)||jsonb_build_object('resolvedBy','kanban','resolvedAt',now()),
             updated_at=now()
         WHERE id=$1 RETURNING *`,
        [id, stage],
      )
    ).rows[0];
  } else if (stage !== 'resolved' && (existing.status === 'resolved' || existing.status === 'dismissed')) {
    updated = (
      await db.query(
        "UPDATE incidents SET kanban_stage=$2, status='detected', updated_at=now() WHERE id=$1 RETURNING *",
        [id, stage],
      )
    ).rows[0];
  } else {
    updated = (
      await db.query('UPDATE incidents SET kanban_stage=$2, updated_at=now() WHERE id=$1 RETURNING *', [id, stage])
    ).rows[0];
  }

  await audit(db, 'admin', 'incident.kanban.move', id, {
    from: existing.kanban_stage,
    to: stage,
    previousStatus: existing.status,
    status: updated.status,
  });
  return updated;
}

/** List Owner Decision Cards for a project (optional status filter). */
export async function listDecisionCards(db: Q, projectId: string, status?: string) {
  if (status && !['open', 'file-bug', 'accept-rule', 'deferred'].includes(status)) {
    throw httpError('Invalid decision card status filter', 400);
  }
  const r = status
    ? await db.query('SELECT * FROM decision_cards WHERE project_id=$1 AND status=$2 ORDER BY created_at DESC LIMIT 200', [projectId, status])
    : await db.query('SELECT * FROM decision_cards WHERE project_id=$1 ORDER BY created_at DESC LIMIT 200', [projectId]);
  return r.rows;
}

/**
 * Answer an Owner Decision Card:
 *  - `accept-rule`: inserts a permanent BRD rule (`source='owner-decision'`) and links `created_rule_id`.
 *  - `file-bug`: creates/updates an incident (`kanban_stage='triage'`) and links `created_incident_id`.
 *  - `defer` / `deferred`: marks card deferred for later triage.
 */
export async function answerDecisionCard(
  db: pg.Pool,
  cardId: string,
  body: {choiceId?: string; effect?: string; note?: string},
) {
  const id = assertUuid(cardId, 'decision card id');
  const choiceId = typeof body?.choiceId === 'string' ? body.choiceId.trim() : '';
  if (!choiceId) throw httpError('choiceId is required', 400);
  const note = typeof body?.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 1000) : null;

  return transaction(db, async c => {
    const card = (await c.query('SELECT * FROM decision_cards WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!card) throw httpError('Unknown decision card', 404);

    const choices: {id: string; label: string; effect: string}[] = Array.isArray(card.choices) ? card.choices : [];
    const matchedChoice = choices.find(ch => ch.id === choiceId);
    const rawEffect = body?.effect ? String(body.effect).trim() : matchedChoice?.effect ?? '';
    const normalizedEffect = rawEffect === 'defer' ? 'deferred' : rawEffect;

    if (!['file-bug', 'accept-rule', 'deferred'].includes(normalizedEffect)) {
      throw httpError('effect must be one of: file-bug, accept-rule, deferred', 400);
    }

    let createdRuleId: string | null = card.created_rule_id ?? null;
    let createdIncidentId: string | null = card.created_incident_id ?? null;
    let createdRule: any = null;
    let createdIncident: any = null;

    if (normalizedEffect === 'accept-rule') {
      const ruleKey = sanitizeSlug(`owner-${card.card_key}`, `owner-${card.id.slice(0, 12)}`, 60);
      const choiceLabel = matchedChoice?.label ?? choiceId;
      const requirement = note
        ? `${card.summary} — Owner decision (${choiceLabel}): ${note}`.slice(0, 1200)
        : `${card.summary} — Owner decision: ${choiceLabel}`.slice(0, 1200);
      const surface = card.api_observation ? 'api' : 'android';
      createdRule = (
        await c.query(
          `INSERT INTO brd_rules(id, project_id, rule_key, title, category, requirement, citation, surface, source, active, metadata)
           VALUES($1,$2,$3,$4,'owner-decision',$5,$6,$7,'owner-decision',true,$8::jsonb)
           ON CONFLICT (project_id, rule_key) DO UPDATE SET
             title = excluded.title,
             requirement = excluded.requirement,
             citation = excluded.citation,
             surface = excluded.surface,
             active = true,
             metadata = excluded.metadata,
             updated_at = now()
           RETURNING *`,
          [
            crypto.randomUUID(),
            card.project_id,
            ruleKey,
            String(card.title).slice(0, 200),
            requirement,
            String(card.brd_citation || 'Owner decision').slice(0, 260),
            surface,
            JSON.stringify({
              from: 'decision-card',
              cardId: card.id,
              cardKey: card.card_key,
              choiceId,
              route: card.route,
              stateId: card.state_id,
              apiObservation: card.api_observation ?? null,
              ownerNote: note,
            }),
          ],
        )
      ).rows[0];
      createdRuleId = createdRule.id;
    } else if (normalizedEffect === 'file-bug') {
      if (card.created_rule_id) {
        await c.query('UPDATE brd_rules SET active=false, updated_at=now() WHERE id=$1', [card.created_rule_id]);
        createdRuleId = null;
      }
      const surface = card.api_observation ? 'api' : 'android';
      const location = card.api_observation
        ? `${card.api_observation.method} ${card.api_observation.path}`.slice(0, 300)
        : String(card.route || '/unknown').slice(0, 300);
      const probe = {surface: surface as 'api' | 'android', location, deviceProfile: 'any', defectClass: 'owner-confirmed-defect'};
      const probeKey = probeKeyFor(card.project_id, card.environment_id ?? null, probe);
      const fingerprint = fingerprintFor(probeKey, probe, card.card_key);
      const details = {
        probe,
        source: 'decision-card',
        cardId: card.id,
        cardKey: card.card_key,
        route: card.route,
        stateId: card.state_id,
        summary: card.summary,
        minimalSteps: card.minimal_steps,
        screenshotRef: card.screenshot_ref,
        apiObservation: card.api_observation,
        brdCitation: card.brd_citation,
        choiceId,
        ownerNote: note,
      };
      createdIncident = (
        await c.query(
          `INSERT INTO incidents(
             id, project_id, job_id, fingerprint, title, status, kanban_stage, details,
             fingerprint_version, environment_id, surface, location, device_profile,
             defect_class, signature, probe_key, severity, occurrence_count, first_seen_at, last_seen_at, last_job_id
           ) VALUES($1,$2,$3,$4,$5,'detected','triage',$6,2,$7,$8,$9,'any','owner-confirmed-defect',$10,$11,'P2',1,now(),now(),$3)
           ON CONFLICT (fingerprint) DO UPDATE SET
             title = excluded.title,
             details = excluded.details,
             kanban_stage = 'triage',
             status = CASE WHEN incidents.status IN ('resolved', 'dismissed') THEN 'detected' ELSE incidents.status END,
             occurrence_count = incidents.occurrence_count + 1,
             last_seen_at = now(),
             updated_at = now()
           RETURNING *`,
          [
            crypto.randomUUID(),
            card.project_id,
            card.job_id ?? null,
            fingerprint,
            String(card.title).slice(0, 240),
            details,
            card.environment_id ?? null,
            surface,
            location,
            card.card_key,
            probeKey,
          ],
        )
      ).rows[0];
      createdIncidentId = createdIncident.id;
    } else if (normalizedEffect === 'deferred' && card.created_rule_id) {
      await c.query('UPDATE brd_rules SET active=false, updated_at=now() WHERE id=$1', [card.created_rule_id]);
      createdRuleId = null;
    }

    const updatedCard = (
      await c.query(
        `UPDATE decision_cards
         SET status=$2, selected_choice=$3, owner_note=$4,
             created_rule_id=$5, created_incident_id=$6,
             answered_at=now(), updated_at=now()
         WHERE id=$1
         RETURNING *`,
        [id, normalizedEffect, choiceId, note, createdRuleId, createdIncidentId],
      )
    ).rows[0];

    await audit(c, 'admin', 'decision-card.answer', id, {
      cardKey: card.card_key,
      choiceId,
      effect: normalizedEffect,
      createdRuleId,
      createdIncidentId,
    });

    return {card: updatedCard, createdRule, createdIncident};
  });
}

/** List quarantined generated tests for a project (optional status filter). */
export async function listQuarantinedTests(db: Q, projectId: string, status?: string) {
  if (status && !['quarantined', 'verifying', 'verified', 'promoted', 'rejected'].includes(status)) {
    throw httpError('Invalid quarantine status filter', 400);
  }
  const r = status
    ? await db.query('SELECT * FROM quarantined_tests WHERE project_id=$1 AND status=$2 ORDER BY updated_at DESC LIMIT 200', [projectId, status])
    : await db.query('SELECT * FROM quarantined_tests WHERE project_id=$1 ORDER BY updated_at DESC LIMIT 200', [projectId]);
  return r.rows;
}

async function runInTx<T>(db: Q, fn: (c: Q) => Promise<T>): Promise<T> {
  if ('connect' in db && typeof db.connect === 'function') {
    return transaction(db as pg.Pool, c => fn(c));
  }
  return fn(db);
}

/** Record deterministic replay verification trials; requires 3/3 consistent passes to reach `verified`. */
export async function recordQuarantineVerification(
  db: Q,
  testId: string,
  body: {replayTrials?: number; replayPassed?: number; runs?: unknown[]},
) {
  const id = assertUuid(testId, 'quarantined test id');
  const replayTrials = Number(body?.replayTrials);
  const replayPassed = Number(body?.replayPassed);
  if (!Number.isInteger(replayTrials) || replayTrials < 0 || replayTrials > 100) {
    throw httpError('replayTrials must be an integer between 0 and 100', 400);
  }
  if (!Number.isInteger(replayPassed) || replayPassed < 0 || replayPassed > replayTrials) {
    throw httpError('replayPassed must be an integer between 0 and replayTrials', 400);
  }
  const runs = Array.isArray(body?.runs) ? body.runs.slice(0, 50) : [];
  if (runs.length > 0 && runs.every(r => r && typeof r === 'object' && typeof (r as any).passed === 'boolean')) {
    const runPassed = runs.filter(r => (r as any).passed === true).length;
    if (runs.length !== replayTrials || runPassed !== replayPassed) {
      throw httpError(
        `replayTrials/replayPassed (${replayPassed}/${replayTrials}) must match provided runs (${runPassed}/${runs.length})`,
        400,
      );
    }
  }

  return runInTx(db, async c => {
    const existing = (await c.query('SELECT * FROM quarantined_tests WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!existing) throw httpError('Unknown quarantined test', 404);
    if (existing.status === 'promoted' || existing.status === 'rejected') {
      throw httpError(`Cannot update verification on a ${existing.status} test`, 409);
    }

    const nextStatus = replayPassed >= 3 && replayPassed === replayTrials ? 'verified' : 'quarantined';
    const updated = (
      await c.query(
        `UPDATE quarantined_tests
         SET replay_trials=$2, replay_passed=$3, replay_runs=$4::jsonb, status=$5, updated_at=now()
         WHERE id=$1
         RETURNING *`,
        [id, replayTrials, replayPassed, JSON.stringify(runs), nextStatus],
      )
    ).rows[0];

    await audit(c, 'admin', 'quarantine.verify', id, {
      testKey: existing.test_key,
      replayTrials,
      replayPassed,
      status: nextStatus,
    });
    return updated;
  });
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * Strictly resolve a target promotion directory and filename confined within `root`.
 * Rejects path traversal (`..`), absolute paths, invalid filenames, and any symlink escaping `root`.
 */
function resolveConfinedPromotionTarget(opts: {
  projectName: string;
  config: any;
  format: 'maestro-yaml' | 'flutter-dart';
  testKey: string;
  requestedFilename?: string;
}): {destPath: string; promotedRelPath: string} {
  const rootReal = fs.realpathSync(root);

  const defaultExt = opts.format === 'flutter-dart' ? '.dart' : '.yaml';
  let filename: string;
  if (opts.requestedFilename !== undefined && opts.requestedFilename !== null && String(opts.requestedFilename).length > 0) {
    filename = String(opts.requestedFilename);
  } else {
    const stem = sanitizeSlug(opts.testKey.replace(/\.(?:ya?ml|dart)$/i, ''), 'promoted-test', 70);
    filename = `${stem}${defaultExt}`;
  }

  if (
    filename.includes('\0') ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('..') ||
    !PROMOTED_FILENAME_RE.test(filename)
  ) {
    throw httpError('Invalid promotion filename: must match ^[a-z0-9][a-z0-9._-]{1,80}\\.(?:ya?ml|dart)$ without traversal', 400, 'invalid-filename');
  }

  if (opts.format === 'maestro-yaml' && !/\.ya?ml$/.test(filename)) {
    throw httpError('Maestro YAML test filename must end with .yaml or .yml', 400, 'invalid-filename');
  }
  if (opts.format === 'flutter-dart' && !/\.dart$/.test(filename)) {
    throw httpError('Flutter Dart test filename must end with .dart', 400, 'invalid-filename');
  }

  const targets: any[] = Array.isArray(opts.config?.targets) ? opts.config.targets : [];
  const flutterTarget =
    targets.find(t => t?.kind === 'flutter' && typeof t?.maestroFlowsDir === 'string' && t.maestroFlowsDir.trim()) ??
    targets.find(t => t?.kind === 'flutter');

  let relDir: string;
  const declaredDir = typeof flutterTarget?.maestroFlowsDir === 'string' ? flutterTarget.maestroFlowsDir.trim() : '';
  if (declaredDir) {
    if (declaredDir.includes('\0') || path.isAbsolute(declaredDir) || declaredDir.split(/[\\/]/).includes('..')) {
      throw httpError('Target maestroFlowsDir must be a relative path inside the repository without ..', 400, 'path-traversal');
    }
    if (opts.format === 'maestro-yaml') {
      relDir = declaredDir;
    } else {
      const parent = path.dirname(declaredDir);
      relDir = parent && parent !== '.' ? path.join(parent, 'quarantine-promoted') : path.join(declaredDir, 'quarantine-promoted');
    }
  } else {
    const projSlug = sanitizeSlug(opts.projectName, 'project', 48);
    relDir = opts.format === 'maestro-yaml'
      ? path.join('targets', projSlug, 'flutter', 'flows')
      : path.join('targets', projSlug, 'flutter', 'quarantine-promoted');
  }

  const resolvedDir = path.resolve(rootReal, relDir);
  const lexicalRel = path.relative(rootReal, resolvedDir);
  if (!lexicalRel || lexicalRel === '..' || lexicalRel.startsWith('..' + path.sep) || path.isAbsolute(lexicalRel)) {
    throw httpError('Promotion target directory escapes repository root', 400, 'path-confinement');
  }
  const topSegment = lexicalRel.split(path.sep)[0];
  if (topSegment !== 'targets' && topSegment !== '.state') {
    throw httpError('Promotion target directory must reside under targets/ or .state/', 400, 'path-confinement');
  }

  // Verify every existing path segment (including dangling symlinks) stays strictly inside `rootReal`.
  let probe = resolvedDir;
  let existingStat = lstatOrNull(probe);
  while (!existingStat) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
    existingStat = lstatOrNull(probe);
  }
  if (existingStat?.isSymbolicLink()) {
    throw httpError('Promotion target path contains a symbolic link', 400, 'symlink-escape');
  }
  let existingReal: string;
  try {
    existingReal = fs.realpathSync(probe);
  } catch {
    throw httpError('Promotion target path cannot be safely resolved inside repository root', 400, 'symlink-escape');
  }
  if (existingReal !== rootReal && !existingReal.startsWith(rootReal + path.sep)) {
    throw httpError('Promotion target path escapes repository root via symlink', 400, 'symlink-escape');
  }

  let effectiveDir = resolvedDir;
  try {
    fs.mkdirSync(effectiveDir, {recursive: true});
  } catch (e: any) {
    // Containerized coordinator with read-only rootfs and unmounted targets/: fall back to .state/promoted/<relDir>.
    if (e?.code === 'EROFS' && topSegment === 'targets') {
      effectiveDir = path.resolve(rootReal, '.state', 'promoted', lexicalRel);
      fs.mkdirSync(effectiveDir, {recursive: true});
    } else {
      throw e;
    }
  }
  const dirReal = fs.realpathSync(effectiveDir);
  if (!dirReal.startsWith(rootReal + path.sep)) {
    throw httpError('Resolved promotion directory escapes repository root', 400, 'symlink-escape');
  }

  const destPath = path.resolve(dirReal, filename);
  if (path.dirname(destPath) !== dirReal || !destPath.startsWith(dirReal + path.sep)) {
    throw httpError('Resolved promotion file escapes target directory', 400, 'path-confinement');
  }
  const destStat = lstatOrNull(destPath);
  if (destStat?.isSymbolicLink()) {
    throw httpError('Refusing to overwrite a symbolic link during test promotion', 400, 'symlink-escape');
  }
  if (destStat) {
    throw httpError(`Refusing to overwrite existing test file "${filename}" during promotion`, 409, 'file-exists');
  }

  const promotedRelPath = path.relative(rootReal, destPath).split(path.sep).join('/');
  return {destPath, promotedRelPath};
}

function writeFileNoFollow(destPath: string, content: string) {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(destPath, flags, 0o644);
  } catch (e: any) {
    if (e?.code === 'EEXIST') throw httpError('Refusing to overwrite an existing file during test promotion', 409, 'file-exists');
    throw e;
  }
  try {
    fs.writeFileSync(fd, content, {encoding: 'utf8'});
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Promote a quarantined test into the target's confined test directory.
 * Enforces the strict 3/3 replay consistency gate and repository-root path/symlink confinement.
 */
export async function promoteQuarantinedTest(
  db: Q,
  testId: string,
  body: {note?: string; filename?: string} = {},
) {
  const id = assertUuid(testId, 'quarantined test id');
  return runInTx(db, async c => {
    const row = (
      await c.query(
        `SELECT q.*, p.name AS project_name, p.config AS project_config
         FROM quarantined_tests q
         JOIN projects p ON p.id = q.project_id
         WHERE q.id=$1
         FOR UPDATE OF q`,
        [id],
      )
    ).rows[0];
    if (!row) throw httpError('Unknown quarantined test', 404);
    if (row.status === 'rejected') throw httpError('Cannot promote a rejected test', 400);
    if (row.status === 'promoted') throw httpError('Quarantined test has already been promoted', 409);

    const trials = Number(row.replay_trials ?? 0);
    const passed = Number(row.replay_passed ?? 0);
    if (row.status !== 'verified' || !(passed >= 3 && passed === trials)) {
      throw httpError(
        `Promotion requires strict 3/3 consistent replay verification (currently ${passed}/${trials}, status=${row.status})`,
        400,
        'verification-gate',
      );
    }

    let {destPath, promotedRelPath} = resolveConfinedPromotionTarget({
      projectName: row.project_name,
      config: row.project_config,
      format: row.format,
      testKey: row.test_key,
      requestedFilename: body?.filename,
    });

    try {
      writeFileNoFollow(destPath, String(row.content));
    } catch (e: any) {
      if (e?.code === 'EROFS' && promotedRelPath.startsWith('targets/')) {
        const rootReal = fs.realpathSync(root);
        const stagedPath = path.resolve(rootReal, '.state', 'promoted', promotedRelPath);
        fs.mkdirSync(path.dirname(stagedPath), {recursive: true});
        writeFileNoFollow(stagedPath, String(row.content));
        destPath = stagedPath;
        promotedRelPath = path.relative(rootReal, stagedPath).split(path.sep).join('/');
      } else {
        throw e;
      }
    }
    const note = typeof body?.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 1000) : null;

    const updated = (
      await c.query(
        `UPDATE quarantined_tests
         SET status='promoted', promoted_path=$2, reviewer_note=$3, reviewed_at=now(), updated_at=now()
         WHERE id=$1 AND status='verified'
         RETURNING *`,
        [id, promotedRelPath, note],
      )
    ).rows[0];

    await audit(c, 'admin', 'quarantine.promote', id, {
      testKey: row.test_key,
      format: row.format,
      promotedPath: promotedRelPath,
      replayPassed: passed,
      replayTrials: trials,
    });
    return updated;
  });
}

/** Reject a quarantined test with an optional reviewer note. */
export async function rejectQuarantinedTest(db: Q, testId: string, body: {note?: string} = {}) {
  const id = assertUuid(testId, 'quarantined test id');
  return runInTx(db, async c => {
    const existing = (await c.query('SELECT * FROM quarantined_tests WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!existing) throw httpError('Unknown quarantined test', 404);
    if (existing.status === 'promoted') throw httpError('Cannot reject an already promoted test', 409);

    const note = typeof body?.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 1000) : null;
    const updated = (
      await c.query(
        `UPDATE quarantined_tests
         SET status='rejected', reviewer_note=$2, reviewed_at=now(), updated_at=now()
         WHERE id=$1 AND status<>'promoted'
         RETURNING *`,
        [id, note],
      )
    ).rows[0];

    await audit(c, 'admin', 'quarantine.reject', id, {testKey: existing.test_key, note});
    return updated;
  });
}

export type CoverageLedgerItem = {
  catalogKind: 'flutter-route' | 'api-op' | 'web-route';
  itemKey: string;
  status: string;
  source: string;
  lastJobId: string | null;
  lastStatusCode: number | null;
  durationMs: number | null;
  hitCount: number;
  detail: Record<string, unknown>;
  lastCheckedAt: string | null;
};

/**
 * Unified Full-Catalog Coverage Ledger combining `catalog_coverage`, `screen_coverage`,
 * live `api_operations`, manifest web `routeSeeds`, and Flutter `explorer.routeCatalogCount`.
 */
export async function getCoverageLedger(
  db: Q,
  projectId: string,
  config: any,
  filters: {kind?: string; status?: string; search?: string} = {},
) {
  const [catRes, screenRes, apiOpsRes] = await Promise.all([
    db.query(
      `SELECT catalog_kind, item_key, status, source, last_job_id, last_status_code,
              duration_ms, hit_count, detail, last_checked_at
       FROM catalog_coverage
       WHERE project_id=$1
       ORDER BY catalog_kind, item_key`,
      [projectId],
    ),
    db.query(
      `SELECT surface, location, sum(visit_count)::int AS visits, max(last_visited_at) AS last_visited_at,
              (array_agg(last_job_id ORDER BY last_visited_at DESC NULLS LAST))[1] AS last_job_id
       FROM screen_coverage
       WHERE project_id=$1
       GROUP BY surface, location`,
      [projectId],
    ),
    db.query(
      `SELECT DISTINCT method, path_template, source_ref
       FROM api_operations
       WHERE project_id=$1 AND source='live-schema'
       ORDER BY method, path_template`,
      [projectId],
    ),
  ]);

  const flutterMap = new Map<string, CoverageLedgerItem>();
  const apiMap = new Map<string, CoverageLedgerItem>();
  const webMap = new Map<string, CoverageLedgerItem>();

  for (const row of catRes.rows) {
    const item: CoverageLedgerItem = {
      catalogKind: row.catalog_kind,
      itemKey: row.item_key,
      status: row.status,
      source: row.source,
      lastJobId: row.last_job_id ?? null,
      lastStatusCode: row.last_status_code ?? null,
      durationMs: row.duration_ms ?? null,
      hitCount: Number(row.hit_count ?? 0),
      detail: row.detail ?? {},
      lastCheckedAt: row.last_checked_at ? new Date(row.last_checked_at).toISOString() : null,
    };
    if (item.catalogKind === 'flutter-route') flutterMap.set(item.itemKey, item);
    else if (item.catalogKind === 'api-op') apiMap.set(item.itemKey, item);
    else if (item.catalogKind === 'web-route') webMap.set(item.itemKey, item);
  }

  for (const sc of screenRes.rows) {
    const visitedAt = sc.last_visited_at ? new Date(sc.last_visited_at).toISOString() : null;
    const visits = Number(sc.visits ?? 0);
    // Only merge route paths into the Flutter route catalog (widget-matrix case names like `LoginScreen` are not GoRouter paths).
    if (sc.surface === 'android' || (sc.surface === 'flutter' && typeof sc.location === 'string' && sc.location.startsWith('/'))) {
      const existing = flutterMap.get(sc.location);
      if (!existing) {
        flutterMap.set(sc.location, {
          catalogKind: 'flutter-route',
          itemKey: sc.location,
          status: visits > 0 ? 'clean' : 'uncovered',
          source: 'screen_coverage',
          lastJobId: sc.last_job_id ?? null,
          lastStatusCode: null,
          durationMs: null,
          hitCount: visits,
          detail: {surface: sc.surface},
          lastCheckedAt: visitedAt,
        });
      } else if (existing.status === 'uncovered' && visits > 0) {
        existing.status = 'clean';
        existing.hitCount = Math.max(existing.hitCount, visits);
        existing.lastCheckedAt = existing.lastCheckedAt ?? visitedAt;
        existing.lastJobId = existing.lastJobId ?? sc.last_job_id ?? null;
      }
    } else if (sc.surface === 'web') {
      const existing = webMap.get(sc.location);
      if (!existing) {
        webMap.set(sc.location, {
          catalogKind: 'web-route',
          itemKey: sc.location,
          status: visits > 0 ? 'clean' : 'uncovered',
          source: 'screen_coverage',
          lastJobId: sc.last_job_id ?? null,
          lastStatusCode: null,
          durationMs: null,
          hitCount: visits,
          detail: {},
          lastCheckedAt: visitedAt,
        });
      } else if (existing.status === 'uncovered' && visits > 0) {
        existing.status = 'clean';
        existing.hitCount = Math.max(existing.hitCount, visits);
        existing.lastCheckedAt = existing.lastCheckedAt ?? visitedAt;
        existing.lastJobId = existing.lastJobId ?? sc.last_job_id ?? null;
      }
    }
  }

  for (const op of apiOpsRes.rows) {
    const key = `${op.method} ${op.path_template}`;
    if (!apiMap.has(key)) {
      apiMap.set(key, {
        catalogKind: 'api-op',
        itemKey: key,
        status: 'uncovered',
        source: 'live-schema',
        lastJobId: null,
        lastStatusCode: null,
        durationMs: null,
        hitCount: 0,
        detail: op.source_ref ? {schemaPath: op.source_ref} : {},
        lastCheckedAt: null,
      });
    }
  }

  let declaredFlutterCatalogCount = 0;
  for (const target of Array.isArray(config?.targets) ? config.targets : []) {
    if (target?.kind === 'web' && Array.isArray(target.routeSeeds)) {
      for (const seed of target.routeSeeds) {
        if (typeof seed !== 'string' || !seed.trim()) continue;
        if (!webMap.has(seed)) {
          webMap.set(seed, {
            catalogKind: 'web-route',
            itemKey: seed,
            status: 'uncovered',
            source: 'manifest',
            lastJobId: null,
            lastStatusCode: null,
            durationMs: null,
            hitCount: 0,
            detail: {targetId: target.id ?? null},
            lastCheckedAt: null,
          });
        }
      }
    } else if (target?.kind === 'flutter' && Number.isInteger(target?.explorer?.routeCatalogCount)) {
      declaredFlutterCatalogCount += Number(target.explorer.routeCatalogCount);
    }
  }

  const flutterItems = [...flutterMap.values()].sort((a, b) => a.itemKey.localeCompare(b.itemKey));
  const apiItems = [...apiMap.values()].sort((a, b) => a.itemKey.localeCompare(b.itemKey));
  const webItems = [...webMap.values()].sort((a, b) => a.itemKey.localeCompare(b.itemKey));

  const pct = (covered: number, total: number) => (total > 0 ? Number(((covered / total) * 100).toFixed(2)) : 0);

  const flClean = flutterItems.filter(i => i.status === 'clean').length;
  const flError = flutterItems.filter(i => i.status === 'error').length;
  const flRedirected = flutterItems.filter(i => i.status === 'redirected').length;
  const flRequiresExtra = flutterItems.filter(i => i.status === 'requires-extra').length;
  // Crashed (`error`) and un-openable (`requires-extra`) routes are tracked in `attempted`, not inflated into `covered`.
  const flCovered = flClean + flRedirected;
  const flAttempted = flClean + flError + flRedirected + flRequiresExtra;
  const flTotal = Math.max(flutterItems.length, declaredFlutterCatalogCount);
  const flUncovered = Math.max(0, flTotal - flAttempted);

  const api2xx = apiItems.filter(i => i.status === '2xx' || i.status === 'clean').length;
  const apiRedirected = apiItems.filter(i => i.status === 'redirected').length;
  const api4xx = apiItems.filter(i => i.status === '4xx').length;
  const api5xx = apiItems.filter(i => i.status === '5xx').length;
  const apiErr = apiItems.filter(i => i.status === 'error').length;
  const apiSkipped = apiItems.filter(i => i.status === 'skipped').length;
  // Transport/timeout/upstream-502 errors and skipped ops never count as covered operations.
  const apiCovered = api2xx + apiRedirected + api4xx + api5xx;
  const apiTotal = apiItems.length;
  const apiUncovered = apiItems.filter(i => i.status === 'uncovered').length;

  const webCovered = webItems.filter(i => i.status !== 'uncovered' && i.status !== 'skipped' && i.status !== 'error').length;
  const webError = webItems.filter(i => i.status === 'error').length;
  const webSkipped = webItems.filter(i => i.status === 'skipped').length;
  const webTotal = webItems.length;
  const webUncovered = webItems.filter(i => i.status === 'uncovered').length;

  let items: CoverageLedgerItem[] = [...flutterItems, ...apiItems, ...webItems];
  if (filters.kind && ['flutter-route', 'api-op', 'web-route'].includes(filters.kind)) {
    items = items.filter(i => i.catalogKind === filters.kind);
  }
  if (filters.status) {
    items = items.filter(i => i.status === filters.status);
  }
  if (filters.search && filters.search.trim()) {
    const q = filters.search.trim().toLowerCase();
    items = items.filter(i => i.itemKey.toLowerCase().includes(q));
  }

  return {
    summary: {
      flutterRoutes: {
        total: flTotal,
        covered: flCovered,
        attempted: flAttempted,
        clean: flClean,
        error: flError,
        redirected: flRedirected,
        requiresExtra: flRequiresExtra,
        uncovered: flUncovered,
        pct: pct(flCovered, flTotal),
      },
      apiOps: {
        total: apiTotal,
        covered: apiCovered,
        ok2xx: api2xx,
        redirected: apiRedirected,
        validated4xx: api4xx,
        defect5xx: api5xx,
        error: apiErr,
        skipped: apiSkipped,
        uncovered: apiUncovered,
        pct: pct(apiCovered, apiTotal),
      },
      webRoutes: {
        total: webTotal,
        covered: webCovered,
        error: webError,
        skipped: webSkipped,
        uncovered: webUncovered,
        pct: pct(webCovered, webTotal),
      },
    },
    items,
  };
}

/**
 * Enqueue full-catalog coverage sweep jobs using `createJob`:
 *  - `api`: queues `api-coverage`
 *  - `flutter`: queues `mobile-explore` with `sweepAllRoutes: true` (resolving latest passed `flutter-build` + connected granted device when omitted)
 *  - `web`: queues `web` over declared `routeSeeds`
 */
export async function enqueueCoverageSweep(db: Q, project: any, body: any = {}) {
  const validSurfaces = ['api', 'flutter', 'web'] as const;
  type SweepSurface = (typeof validSurfaces)[number];

  let requested: SweepSurface[];
  if (Array.isArray(body?.surfaces) && body.surfaces.length) {
    requested = body.surfaces.filter((s: unknown): s is SweepSurface => validSurfaces.includes(s as SweepSurface));
    if (!requested.length) throw httpError('surfaces must include at least one of: api, flutter, web', 400);
  } else if (typeof body?.surface === 'string' && body.surface !== 'all') {
    if (!validSurfaces.includes(body.surface as SweepSurface)) throw httpError('Invalid surface; expected api, flutter, web, or all', 400);
    requested = [body.surface as SweepSurface];
  } else {
    requested = ['api', 'flutter', 'web'];
  }

  const envs = (await db.query('SELECT id, name, kind FROM environments WHERE project_id=$1 ORDER BY name', [project.id])).rows;
  const chosenEnv = body?.environment
    ? envs.find(e => e.name === body.environment)
    : envs.find(e => e.kind === 'local') ?? envs[0];
  if (!chosenEnv) throw httpError(body?.environment ? `Unknown environment ${body.environment}` : 'Project has no environments', 400);

  const targets: any[] = Array.isArray(project.config?.targets) ? project.config.targets : [];
  const apiTarget = targets.find(t => t?.kind === 'api' && t.environment === chosenEnv.name);
  const flutterTarget = targets.find(t => t?.kind === 'flutter' && t.environment === chosenEnv.name);
  const webTarget = targets.find(t => t?.kind === 'web' && t.environment === chosenEnv.name);

  const queued: {surface: SweepSurface; engine: string; job: any}[] = [];
  const skipped: {surface: SweepSurface; reason: string}[] = [];
  const denied: {surface: SweepSurface; engine: string; error: string; code?: string}[] = [];

  for (const surface of [...new Set(requested)]) {
    if (surface === 'api') {
      if (!apiTarget) {
        skipped.push({surface, reason: `No api target configured for environment ${chosenEnv.name}`});
        continue;
      }
      const apiInput = apiCoverageInputSchema.parse({
        ...(body?.concurrency !== undefined ? {concurrency: body.concurrency} : {}),
        ...(body?.timeoutMs !== undefined ? {timeoutMs: body.timeoutMs} : {}),
        ...(body?.includePathRegex !== undefined ? {includePathRegex: body.includePathRegex} : {}),
        ...(body?.maxOps !== undefined ? {maxOps: body.maxOps} : {}),
        ...(body?.safeDestructiveProbe !== undefined ? {safeDestructiveProbe: body.safeDestructiveProbe} : {}),
        ...(body?.userRole !== undefined ? {userRole: body.userRole} : {}),
        ...(body?.adminRole !== undefined ? {adminRole: body.adminRole} : {}),
      });
      try {
        const r = await createJob(
          db,
          {projectId: project.id, engine: 'api-coverage', environment: chosenEnv.name, targetId: apiTarget.id, input: apiInput},
          'admin',
        );
        if (r.denied) denied.push({surface, engine: 'api-coverage', ...r.denied});
        else queued.push({surface, engine: 'api-coverage', job: r.job});
      } catch (e: any) {
        denied.push({surface, engine: 'api-coverage', error: e.message || String(e), code: e.code});
      }
    } else if (surface === 'flutter') {
      if (!flutterTarget) {
        skipped.push({surface, reason: `No flutter target configured for environment ${chosenEnv.name}`});
        continue;
      }
      const firstFlavor = Object.values(flutterTarget.flavors ?? {})[0] as {packageName?: string} | undefined;
      const packageName: string | undefined = body?.packageName ?? flutterTarget.flavors?.dev?.packageName ?? firstFlavor?.packageName;
      let buildJobId: string | undefined = typeof body?.buildJobId === 'string' && body.buildJobId.trim() ? body.buildJobId.trim() : undefined;
      let buildSha256: string | undefined = typeof body?.buildSha256 === 'string' && body.buildSha256.trim() ? body.buildSha256.trim() : undefined;
      if (buildJobId && !buildSha256) {
        buildJobId = assertUuid(buildJobId, 'buildJobId');
        const specific = (
          await db.query(
            `SELECT result->'details'->>'sha256' AS sha
             FROM jobs
             WHERE id=$1 AND project_id=$2 AND engine IN ('flutter-build','apk-import') AND status='passed'
               AND ($3::uuid IS NULL OR environment_id = $3::uuid)
               AND COALESCE(result->'details'->>'mode', 'debug') IN ('debug', 'uploaded')`,
            [buildJobId, project.id, chosenEnv.id ?? null],
          )
        ).rows[0];
        buildSha256 = specific?.sha ?? undefined;
      } else if (!buildJobId && buildSha256) {
        skipped.push({surface, reason: 'Supply buildJobId together with buildSha256 (partial buildSha256 rejected)'});
        continue;
      } else if (!buildJobId && !buildSha256) {
        const latest = (
          await db.query(
            `SELECT id, result->'details'->>'sha256' AS sha
             FROM jobs
             WHERE project_id=$1 AND engine IN ('flutter-build','apk-import') AND status='passed'
               AND ($2::uuid IS NULL OR environment_id = $2::uuid)
               AND ($3::text IS NULL OR target_id IS NULL OR target_id = $3::text)
               AND result->'details'->>'sha256' IS NOT NULL
               AND COALESCE(result->'details'->>'mode', 'debug') IN ('debug', 'uploaded')
             ORDER BY created_at DESC LIMIT 1`,
            [project.id, chosenEnv.id ?? null, flutterTarget.id ?? null],
          )
        ).rows[0];
        if (latest) {
          buildJobId = latest.id;
          buildSha256 = latest.sha;
        }
      }
      if (!buildJobId || !buildSha256) {
        skipped.push({surface, reason: 'No passed debug flutter-build found (or supply buildJobId and buildSha256)'});
        continue;
      }
      let deviceId: string | undefined = typeof body?.deviceId === 'string' ? body.deviceId : undefined;
      if (!deviceId && packageName) {
        const dev = (
          await db.query(
            `SELECT d.id FROM devices d
             JOIN device_package_grants g ON g.device_id=d.id AND g.package_name=$1
             WHERE d.info->>'status'='connected' AND d.last_seen > now() - interval '60 seconds'
               AND (d.kind <> 'emulator' OR d.avd_name LIKE 'ta-%')
               AND NOT EXISTS (SELECT 1 FROM resource_leases r WHERE r.name='device:'||d.id)
             ORDER BY d.kind='physical' DESC, d.id LIMIT 1`,
            [packageName],
          )
        ).rows[0];
        deviceId = dev?.id;
      }
      if (!deviceId) {
        skipped.push({surface, reason: 'No connected granted device available for flutter route sweep'});
        continue;
      }
      try {
        const r = await createJob(
          db,
          {
            projectId: project.id,
            engine: 'mobile-explore',
            environment: chosenEnv.name,
            targetId: flutterTarget.id,
            deviceId,
            packageName,
            input: {
              buildJobId,
              buildSha256,
              strategy: body?.strategy ?? 'rule',
              sweepAllRoutes: true,
              ...(body?.maxSteps !== undefined ? {maxSteps: body.maxSteps} : {}),
              ...(apiTarget ? {apiTargetId: apiTarget.id} : {}),
            },
          },
          'admin',
        );
        if (r.denied) denied.push({surface, engine: 'mobile-explore', ...r.denied});
        else queued.push({surface, engine: 'mobile-explore', job: r.job});
      } catch (e: any) {
        denied.push({surface, engine: 'mobile-explore', error: e.message || String(e), code: e.code});
      }
    } else if (surface === 'web') {
      if (!webTarget) {
        skipped.push({surface, reason: `No web target configured for environment ${chosenEnv.name}`});
        continue;
      }
      const routes = Array.isArray(body?.routes) && body.routes.length
        ? body.routes.filter((r: unknown) => typeof r === 'string')
        : Array.isArray(webTarget.routeSeeds) && webTarget.routeSeeds.length
          ? webTarget.routeSeeds
          : undefined;
      try {
        const r = await createJob(
          db,
          {
            projectId: project.id,
            engine: 'web',
            environment: chosenEnv.name,
            targetId: webTarget.id,
            input: {mode: body?.webMode ?? 'matrix', ...(routes ? {routes} : {})},
          },
          'admin',
        );
        if (r.denied) denied.push({surface, engine: 'web', ...r.denied});
        else queued.push({surface, engine: 'web', job: r.job});
      } catch (e: any) {
        denied.push({surface, engine: 'web', error: e.message || String(e), code: e.code});
      }
    }
  }

  await audit(db, 'admin', 'coverage.sweep', project.name, {
    environment: chosenEnv.name,
    surfaces: requested,
    queued: queued.map(q => ({surface: q.surface, engine: q.engine, jobId: q.job.id})),
    skipped,
    denied,
  });

  return {environment: chosenEnv.name, queued, skipped, denied};
}

/** Return BRD rules enriched with latest mobile-explore oracle outcomes, related open incidents, and last check timestamp. */
export async function getBrdTraceability(db: Q, projectId: string, config: any) {
  await syncManifestBrdRules(db, projectId, config);

  const [rulesRes, exploreRes, openIncRes, cardsRes] = await Promise.all([
    db.query('SELECT * FROM brd_rules WHERE project_id=$1 ORDER BY active DESC, category, rule_key', [projectId]),
    db.query(
      `SELECT id, status, updated_at, result->'details'->'oracles' AS oracles
       FROM jobs
       WHERE project_id=$1 AND engine='mobile-explore' AND status IN ('passed', 'failed', 'blocked')
         AND result->'details' ? 'oracles'
       ORDER BY updated_at DESC
       LIMIT 30`,
      [projectId],
    ),
    db.query(
      `SELECT i.id, i.title, i.severity, i.status, i.kanban_stage, i.surface, i.location,
              i.defect_class, i.signature, i.last_seen_at, i.details,
              (SELECT d.invariant FROM incident_diagnoses d WHERE d.incident_id=i.id AND d.invariant IS NOT NULL ORDER BY d.created_at DESC LIMIT 1) AS diagnosis_invariant
       FROM incidents i
       WHERE i.project_id=$1 AND i.status NOT IN ('resolved', 'dismissed')
       ORDER BY i.last_seen_at DESC`,
      [projectId],
    ),
    db.query(
      `SELECT id, card_key, status, created_rule_id, created_incident_id, updated_at
       FROM decision_cards
       WHERE project_id=$1`,
      [projectId],
    ),
  ]);

  const latestOracleById = new Map<string, {status: string; summary: string; detail: any; jobId: string; checkedAt: string}>();
  for (const job of exploreRes.rows) {
    const outcomes = Array.isArray(job.oracles) ? job.oracles : [];
    const checkedAt = new Date(job.updated_at).toISOString();
    for (const o of outcomes) {
      if (typeof o?.id !== 'string' || latestOracleById.has(o.id)) continue;
      latestOracleById.set(o.id, {
        status: String(o.status ?? 'skipped'),
        summary: redact(String(o.summary ?? '')),
        detail: o.detail ?? null,
        jobId: job.id,
        checkedAt,
      });
    }
  }

  const cardsByRuleId = new Map<string, any[]>();
  for (const c of cardsRes.rows) {
    if (c.created_rule_id) {
      cardsByRuleId.set(c.created_rule_id, [...(cardsByRuleId.get(c.created_rule_id) ?? []), c]);
    }
  }

  const enriched = rulesRes.rows.map(rule => {
    const latestOracle = rule.oracle_id ? latestOracleById.get(rule.oracle_id) ?? null : null;
    const meta = rule.metadata ?? {};
    const relatedOpenIncidents = openIncRes.rows.filter(inc => {
      if (inc.diagnosis_invariant && inc.diagnosis_invariant === rule.rule_key) return true;
      if (rule.oracle_id) {
        if (inc.defect_class === `oracle:${rule.oracle_id}` || inc.defect_class === rule.oracle_id) return true;
        if (inc.details?.oracleId === rule.oracle_id) return true;
        if (typeof inc.signature === 'string') {
          const sig = inc.signature;
          if (sig === rule.oracle_id || sig.startsWith(rule.oracle_id + ':') || sig.includes(':' + rule.oracle_id + ':') || sig.endsWith(':' + rule.oracle_id)) {
            return true;
          }
        }
      }
      if (typeof meta.defectClass === 'string' && inc.defect_class === meta.defectClass) return true;
      if (typeof meta.cardKey === 'string' && inc.details?.cardKey === meta.cardKey) return true;
      if (inc.details?.ruleKey === rule.rule_key) return true;
      return false;
    });

    let traceabilityStatus: 'passing' | 'failing' | 'needs-decision' | 'blocked' | 'untested' = 'untested';
    if (relatedOpenIncidents.length > 0 || latestOracle?.status === 'failed') traceabilityStatus = 'failing';
    else if (latestOracle?.status === 'decision-needed') traceabilityStatus = 'needs-decision';
    else if (latestOracle?.status === 'passed') traceabilityStatus = 'passing';
    else if (latestOracle?.status === 'blocked') traceabilityStatus = 'blocked';

    const lastCheckedAt =
      latestOracle?.checkedAt ??
      (relatedOpenIncidents[0]?.last_seen_at ? new Date(relatedOpenIncidents[0].last_seen_at).toISOString() : null);

    return {
      ...rule,
      status: traceabilityStatus,
      latestOracle,
      openIncidentsCount: relatedOpenIncidents.length,
      openIncidents: relatedOpenIncidents.slice(0, 10).map(i => ({
        id: i.id,
        title: redact(String(i.title ?? '')),
        severity: i.severity ?? 'P2',
        status: i.status,
        kanbanStage: i.kanban_stage,
        location: i.location,
      })),
      linkedDecisionCards: cardsByRuleId.get(rule.id) ?? [],
      lastCheckedAt,
    };
  });

  const bySource: Record<string, number> = {};
  for (const r of enriched) bySource[r.source] = (bySource[r.source] ?? 0) + 1;

  return {
    summary: {
      total: enriched.length,
      active: enriched.filter(r => r.active).length,
      passing: enriched.filter(r => r.status === 'passing').length,
      failing: enriched.filter(r => r.status === 'failing').length,
      needsDecision: enriched.filter(r => r.status === 'needs-decision').length,
      blocked: enriched.filter(r => r.status === 'blocked').length,
      untested: enriched.filter(r => r.status === 'untested').length,
      bySource,
    },
    rules: enriched,
  };
}

/** Analytics summary: defect precision/dismissals, Android performance timelines, coverage, and model spend. */
export async function getAnalytics(db: Q, projectId: string, config?: any) {
  const [
    incStatusRes,
    incSeverityRes,
    incSurfaceRes,
    incKanbanRes,
    profileJobsRes,
    screenCovRes,
    cardsRes,
    quarantineRes,
    modelUsageRes,
    budget,
    ledger,
  ] = await Promise.all([
    db.query('SELECT status, count(*)::int AS count FROM incidents WHERE project_id=$1 GROUP BY status', [projectId]),
    db.query("SELECT COALESCE(severity,'P2') AS severity, count(*)::int AS count FROM incidents WHERE project_id=$1 AND status NOT IN ('resolved','dismissed') GROUP BY 1", [projectId]),
    db.query("SELECT COALESCE(surface,'legacy') AS surface, count(*)::int AS count FROM incidents WHERE project_id=$1 AND status NOT IN ('resolved','dismissed') GROUP BY 1", [projectId]),
    db.query('SELECT kanban_stage, count(*)::int AS count FROM incidents WHERE project_id=$1 GROUP BY kanban_stage', [projectId]),
    db.query(
      `SELECT id, status, device_id, created_at, updated_at, result->'details' AS details
       FROM jobs
       WHERE project_id=$1 AND engine='android-profile' AND status IN ('passed', 'failed', 'blocked')
       ORDER BY created_at DESC
       LIMIT 30`,
      [projectId],
    ),
    db.query(
      `SELECT surface, count(DISTINCT location)::int AS locations, COALESCE(sum(visit_count),0)::int AS visits
       FROM screen_coverage
       WHERE project_id=$1
       GROUP BY surface
       ORDER BY surface`,
      [projectId],
    ),
    db.query('SELECT status, count(*)::int AS count FROM decision_cards WHERE project_id=$1 GROUP BY status', [projectId]),
    db.query('SELECT status, count(*)::int AS count FROM quarantined_tests WHERE project_id=$1 GROUP BY status', [projectId]),
    db.query(
      `SELECT mu.model, mu.status, count(*)::int AS calls,
              COALESCE(SUM(mu.input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(mu.output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(COALESCE(mu.actual_usd, mu.reserved_usd)), 0) AS spend_usd,
              COALESCE(SUM(mu.actual_usd), 0) AS actual_usd
       FROM model_usage mu
       JOIN jobs j ON j.id = mu.job_id
       WHERE j.project_id = $1
       GROUP BY mu.model, mu.status
       ORDER BY calls DESC`,
      [projectId],
    ),
    setting('budget', db),
    getCoverageLedger(db, projectId, config ?? {}),
  ]);

  const byStatus: Record<string, number> = {};
  let totalIncidents = 0;
  for (const r of incStatusRes.rows) {
    byStatus[r.status] = r.count;
    totalIncidents += r.count;
  }
  const dismissed = byStatus.dismissed ?? 0;
  const resolved = byStatus.resolved ?? 0;
  const open = totalIncidents - dismissed - resolved;
  const confirmed = totalIncidents - dismissed;
  const precisionPct = totalIncidents > 0 ? Number(((confirmed / totalIncidents) * 100).toFixed(2)) : null;
  const dismissalRatePct = totalIncidents > 0 ? Number(((dismissed / totalIncidents) * 100).toFixed(2)) : 0;

  const performanceTimeline = [...profileJobsRes.rows].reverse().map(row => {
    const d = row.details ?? {};
    return {
      jobId: row.id,
      at: new Date(row.updated_at ?? row.created_at).toISOString(),
      status: row.status,
      deviceId: row.device_id ?? null,
      profile: d.profile ?? d.deviceProfile ?? null,
      frames: d.frames ?? null,
      buildP95Ms: numOrNull(d.buildP95Ms),
      rasterP95Ms: numOrNull(d.rasterP95Ms),
      totalP95Ms: numOrNull(d.totalP95Ms),
      pssKiB: numOrNull(d.pssKiB),
      cpuPercent: numOrNull(d.cpuPercent),
      coldStartMs: numOrNull(d.coldStartMs ?? d.startupMs),
    };
  });

  const decisionCardCounts: Record<string, number> = {open: 0, 'file-bug': 0, 'accept-rule': 0, deferred: 0};
  for (const r of cardsRes.rows) decisionCardCounts[r.status] = r.count;

  const quarantineCounts: Record<string, number> = {quarantined: 0, verifying: 0, verified: 0, promoted: 0, rejected: 0};
  for (const r of quarantineRes.rows) quarantineCounts[r.status] = r.count;

  const byModelMap = new Map<string, {model: string; calls: number; succeeded: number; failed: number; inFlight: number; inputTokens: number; outputTokens: number; spendUsd: number}>();
  let totalCalls = 0, succeededCalls = 0, failedCalls = 0, inFlightCalls = 0, totalInputTokens = 0, totalOutputTokens = 0, totalSpendUsd = 0, totalActualUsd = 0;
  for (const r of modelUsageRes.rows) {
    const calls = Number(r.calls ?? 0);
    const inTok = Number(r.input_tokens ?? 0);
    const outTok = Number(r.output_tokens ?? 0);
    const spend = Number(r.spend_usd ?? 0);
    const actual = Number(r.actual_usd ?? 0);
    // Production gateway writes status='settled' (legacy/test fixtures may write 'succeeded'|'completed'|'ok').
    const ok = r.status === 'settled' || r.status === 'succeeded' || r.status === 'completed' || r.status === 'ok';
    const pending = r.status === 'reserved';
    totalCalls += calls;
    if (ok) succeededCalls += calls;
    else if (pending) inFlightCalls += calls;
    else failedCalls += calls;
    totalInputTokens += inTok;
    totalOutputTokens += outTok;
    totalSpendUsd += spend;
    totalActualUsd += actual;
    const entry = byModelMap.get(r.model) ?? {model: r.model, calls: 0, succeeded: 0, failed: 0, inFlight: 0, inputTokens: 0, outputTokens: 0, spendUsd: 0};
    entry.calls += calls;
    if (ok) entry.succeeded += calls;
    else if (pending) entry.inFlight += calls;
    else entry.failed += calls;
    entry.inputTokens += inTok;
    entry.outputTokens += outTok;
    entry.spendUsd = Number((entry.spendUsd + spend).toFixed(6));
    byModelMap.set(r.model, entry);
  }

  return {
    defects: {
      total: totalIncidents,
      open,
      confirmed,
      resolved,
      dismissed,
      precisionPct,
      dismissalRatePct,
      byStatus,
      openBySeverity: Object.fromEntries(incSeverityRes.rows.map(r => [r.severity, r.count])),
      openBySurface: Object.fromEntries(incSurfaceRes.rows.map(r => [r.surface, r.count])),
      byKanbanStage: Object.fromEntries(incKanbanRes.rows.map(r => [r.kanban_stage, r.count])),
    },
    performanceTimeline,
    coverage: {
      ledger: ledger.summary,
      screenCoverage: screenCovRes.rows,
    },
    workflow: {
      decisionCards: {
        ...decisionCardCounts,
        total: Object.values(decisionCardCounts).reduce((a, b) => a + b, 0),
      },
      quarantine: {
        ...quarantineCounts,
        total: Object.values(quarantineCounts).reduce((a, b) => a + b, 0),
      },
    },
    models: {
      totalCalls,
      succeededCalls,
      failedCalls,
      inFlightCalls,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      spendUsd: Number(totalSpendUsd.toFixed(6)),
      actualUsd: Number(totalActualUsd.toFixed(6)),
      byModel: [...byModelMap.values()],
      budget: budget ?? {freeOnly: true},
    },
  };
}

async function readObjectText(s3: S3Client, bucket: string, key: string, maxBytes = 4 * 1024 * 1024): Promise<string | null> {
  try {
    const obj = await s3.send(new GetObjectCommand({Bucket: bucket, Key: key}));
    const body: any = obj.Body;
    if (!body) return null;
    if (Number(obj.ContentLength ?? 0) > maxBytes) {
      body.destroy?.();
      return null;
    }
    if (typeof body[Symbol.asyncIterator] === 'function') {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          body.destroy?.();
          return null;
        }
        chunks.push(buf);
      }
      return redact(Buffer.concat(chunks, total).toString('utf8'));
    }
    const bytes = await body.transformToByteArray?.();
    if (!bytes || bytes.length > maxBytes) return null;
    return redact(Buffer.from(bytes).toString('utf8'));
  } catch {
    return null;
  }
}

function safeJsonParse(raw: string | null): any {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Load a job's replay bundle for the Dashboard Replay Inspector: job metadata, artifact links,
 * screenshot map, and parsed replay artifacts from S3/SeaweedFS when present.
 */
export async function getJobReplay(db: Q, s3: S3Client, bucket: string, jobId: string) {
  const id = assertUuid(jobId, 'job id');
  const job = (await db.query('SELECT * FROM jobs WHERE id=$1', [id])).rows[0];
  if (!job) throw httpError('Unknown job', 404);

  const [artRes, assertRes, cardsRes, testRes, projRes] = await Promise.all([
    db.query("SELECT id, name, mime, sha256, size, object_key, status, created_at FROM artifacts WHERE job_id=$1 AND status='available' ORDER BY created_at", [id]),
    db.query('SELECT probe_key, status, fingerprint, details, recorded_at FROM job_assertions WHERE job_id=$1 ORDER BY id', [id]),
    db.query('SELECT * FROM decision_cards WHERE job_id=$1 ORDER BY created_at DESC', [id]),
    db.query('SELECT * FROM quarantined_tests WHERE job_id=$1 ORDER BY created_at DESC', [id]),
    db.query('SELECT config FROM projects WHERE id=$1', [job.project_id]),
  ]);

  const artifacts = artRes.rows;
  const byName = new Map(artifacts.map(a => [a.name as string, a]));
  const maxTextBytes = 4 * 1024 * 1024;
  const fetchText = (name: string) => {
    const a = byName.get(name);
    if (!a || Number(a.size ?? 0) > maxTextBytes) return Promise.resolve(null);
    return readObjectText(s3, bucket, a.object_key, maxTextBytes);
  };

  const [traceRaw, reportRaw, flowRaw, cardsRaw, replayYaml, replayDart, a11yRaw, temporalRaw, webOutcomeRaw, uxReviewRaw] = await Promise.all([
    fetchText('explore-trace.json'),
    fetchText('mobile-explore.json'),
    fetchText('android-flow.json'),
    fetchText('decision-cards.json'),
    fetchText('replay-journey.yaml'),
    fetchText('replay_journey_test.dart'),
    fetchText('accessibility-audit.json'),
    fetchText('temporal-invariants.json'),
    fetchText('outcome.json'),
    fetchText('ux-review.json'),
  ]);

  const screenshots = artifacts
    .filter(a => /\.(png|jpe?g|webp)$/i.test(a.name))
    .map(a => ({id: a.id, name: a.name, mime: a.mime, size: Number(a.size), url: `/api/v1/artifacts/${a.id}`}));
  const screenshotUrls = Object.fromEntries(screenshots.map(s => [s.name, s.url]));

  const decisionCardsArtifact = safeJsonParse(cardsRaw);
  let trace = safeJsonParse(traceRaw);
  const flowReport = safeJsonParse(flowRaw);
  const webOutcome = safeJsonParse(webOutcomeRaw);
  const uxReviewArtifact = safeJsonParse(uxReviewRaw);

  if (!trace && Array.isArray(flowReport?.steps)) {
    trace = flowReport.steps.map((s: any, idx: number) => ({
      step: idx + 1,
      source: 'flow',
      fromRoute: s.route ?? flowReport.case ?? '/flow',
      toRoute: s.route ?? flowReport.case ?? '/flow',
      action: {kind: s.kind ?? s.command ?? 'step', label: s.selector ?? s.target ?? s.text ?? ''},
      changed: s.status === 'passed',
      durationMs: s.durationMs ?? 0,
      defects: s.status === 'failed' ? [String(s.error ?? s.detail ?? 'step-failed')] : [],
      error: s.error ?? (s.status === 'failed' ? s.detail : undefined),
    }));
  } else if (!trace && webOutcome) {
    // Support web matrix and web explorer runs inside Replay Studio cleanly
    const webTrace: any[] = [];
    if (Array.isArray(webOutcome.explorer?.trace) && webOutcome.explorer.trace.length) {
      for (let i = 0; i < webOutcome.explorer.trace.length; i++) {
        const s = webOutcome.explorer.trace[i];
        webTrace.push({
          step: i + 1,
          source: 'web-explorer',
          fromRoute: s.route ?? '/',
          toRoute: s.landed ?? s.route ?? '/',
          action: {kind: s.action ? 'tap' : 'visit', label: s.clicked ?? s.action ?? s.route ?? ''},
          changed: Boolean(s.changed),
          defects: Array.isArray(s.errors) ? s.errors : [],
        });
      }
    } else if (Array.isArray(webOutcome.routes) && webOutcome.routes.length) {
      for (let i = 0; i < webOutcome.routes.length; i++) {
        const r = webOutcome.routes[i];
        const route = r.path ?? r.route ?? r.location ?? '/';
        const errs: string[] = [];
        if (r.status && Number(r.status) >= 400) errs.push(`HTTP ${r.status}`);
        if (Array.isArray(r.consoleErrors) && r.consoleErrors.length) errs.push(`${r.consoleErrors.length} console error(s)`);
        if (Array.isArray(r.pageErrors) && r.pageErrors.length) errs.push(`${r.pageErrors.length} page error(s)`);
        webTrace.push({
          step: i + 1,
          source: 'web-matrix',
          fromRoute: route,
          toRoute: route,
          action: {kind: 'check', label: `${route}${r.viewport ? ` (${r.viewport})` : ''}`},
          changed: true,
          screenshotRef: r.screenshot ?? undefined,
          defects: errs,
        });
      }
    }
    if (webTrace.length) trace = webTrace;
  } else if (!trace && job.engine === 'ux-review') {
    // Pair ux-review findings with their exact annotated/source screenshots
    const reviews: any[] = Array.isArray(uxReviewArtifact?.reviews)
      ? uxReviewArtifact.reviews
      : Array.isArray(job.result?.details?.reviews)
        ? job.result.details.reviews
        : [];
    const bySha = new Map(artifacts.map(a => [String(a.sha256 ?? ''), a]));
    if (reviews.length) {
      trace = reviews.map((rev: any, idx: number) => {
        const confirmed = Array.isArray(rev.confirmed) ? rev.confirmed : [];
        const loc = rev.location ?? rev.route ?? (rev.name ? '/' + String(rev.name).replace(/^ux-[^-]+-/, '').replace(/\.\w+$/, '') : `/screen-${idx + 1}`);
        const byNameHit = rev.name ? screenshots.find(s => s.name === rev.name) : undefined;
        const byShaHit = rev.sha256 ? bySha.get(String(rev.sha256)) : undefined;
        const uxShot = byNameHit ?? (byShaHit ? {id: byShaHit.id, name: byShaHit.name} : undefined) ?? screenshots[idx];
        return {
          step: idx + 1,
          source: 'ux-review',
          fromRoute: loc,
          toRoute: loc,
          action: {kind: 'check', label: `Visual review · ${loc}`},
          changed: true,
          screenshotId: uxShot?.id,
          screenshotRef: uxShot?.name,
          beforeScreenshotId: uxShot?.id,
          beforeScreenshotRef: uxShot?.name,
          defects: confirmed.map((c: any) => `[${c.severity ?? 'P2'}] ${c.defectClass ?? 'ux'}: ${c.observed ?? ''}`),
          uxFindings: confirmed,
          uxMeta: {model: rev.model, conclusive: rev.conclusive, rejected: rev.rejected, cached: rev.cached},
        };
      });
    }
  }

  const exploreReport = safeJsonParse(reportRaw) ?? flowReport ?? webOutcome;
  const temporalInvariants = safeJsonParse(temporalRaw) ?? exploreReport?.temporalInvariants ?? job.result?.details?.temporalInvariants ?? null;
  const featureMap = Array.isArray(projRes.rows[0]?.config?.featureMap) ? projRes.rows[0].config.featureMap : [];
  const statechart = (Array.isArray(trace) && trace.length) || exploreReport?.graph
    ? buildExploreStatechart({
      trace: Array.isArray(trace) ? trace : [],
      graph: exploreReport?.graph ?? null,
      uiHealth: exploreReport?.uiHealth ?? null,
      silentApiFailures: exploreReport?.silentApiFailures ?? job.result?.details?.silentApiFailures ?? [],
      temporalViolations: temporalInvariants?.violations ?? [],
      featureMap,
      mode: 'route',
    })
    : null;

  const alignment = alignReplaySteps({
    trace: Array.isArray(trace) ? trace : [],
    screenshots,
    artifacts,
    exploreReport,
    assertions: assertRes.rows,
    temporalInvariants,
  });

  return {
    job: {
      id: job.id,
      projectId: job.project_id,
      environmentId: job.environment_id,
      engine: job.engine,
      status: job.status,
      deviceId: job.device_id,
      targetId: job.target_id,
      input: job.input,
      result: job.result,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
    },
    artifacts: artifacts.map(a => ({
      id: a.id,
      name: a.name,
      mime: a.mime,
      sha256: a.sha256,
      size: Number(a.size),
      url: `/api/v1/artifacts/${a.id}`,
    })),
    screenshots,
    screenshotUrls,
    trace,
    alignedSteps: alignment.steps,
    runDefects: alignment.runDefects,
    screenDimensions: alignment.screen,
    alignmentStats: alignment.stats,
    exploreReport,
    featureMap,
    statechart,
    temporalInvariants,
    decisionCards: cardsRes.rows.length ? cardsRes.rows : (Array.isArray(decisionCardsArtifact) ? decisionCardsArtifact : []),
    decisionCardsArtifact,
    replayYaml,
    replayDart,
    accessibilityAudit: safeJsonParse(a11yRaw),
    quarantinedTests: testRes.rows,
    assertions: assertRes.rows,
  };
}

/**
 * Generate a deduplicated, app-agnostic Markdown + JSON coding-agent handoff report listing
 * open confirmed incidents (grouped by severity and surface), open Owner Decision Cards,
 * and Flutter/API/Web catalog coverage ledger metrics.
 */
export async function generateHandoffReport(db: Q, projectId: string, config: any, projectName?: string) {
  const name = projectName ?? (await db.query('SELECT name FROM projects WHERE id=$1', [projectId])).rows[0]?.name ?? projectId;

  const [incRes, cardsRes, quarantineRes, ledger] = await Promise.all([
    db.query(
      `SELECT i.id, i.fingerprint, i.title, i.severity, i.status, i.kanban_stage,
              i.surface, i.location, i.device_profile, i.defect_class, i.signature,
              i.occurrence_count, i.first_seen_at, i.last_seen_at,
              (SELECT json_build_object('status', d.status, 'verdict', d.verdict, 'summary', d.summary, 'suggestedFix', d.suggested_fix, 'citations', d.citations)
               FROM incident_diagnoses d
               WHERE d.incident_id = i.id
               ORDER BY (d.status = 'grounded') DESC, d.created_at DESC
               LIMIT 1) AS diagnosis
       FROM incidents i
       WHERE i.project_id=$1 AND i.status NOT IN ('resolved', 'dismissed')
       ORDER BY array_position(ARRAY['P0','P1','P2','P3'], COALESCE(i.severity,'P2')), i.occurrence_count DESC, i.last_seen_at DESC`,
      [projectId],
    ),
    db.query(
      `SELECT id, card_key, title, route, state_id, summary, minimal_steps, api_observation, brd_citation, choices, status, created_at
       FROM decision_cards
       WHERE project_id=$1 AND status IN ('open', 'deferred')
       ORDER BY created_at DESC`,
      [projectId],
    ),
    db.query('SELECT status, count(*)::int AS count FROM quarantined_tests WHERE project_id=$1 GROUP BY status', [projectId]),
    getCoverageLedger(db, projectId, config),
  ]);

  // Deduplicate by fingerprint (defensive in case of legacy rows).
  const seenFp = new Set<string>();
  const incidents = [];
  for (const r of incRes.rows) {
    const fp = r.fingerprint ?? r.id;
    if (seenFp.has(fp)) continue;
    seenFp.add(fp);
    incidents.push({
      id: r.id,
      title: redact(String(r.title ?? '')),
      severity: (SEVERITY_ORDER as readonly string[]).includes(r.severity) ? r.severity : 'P2',
      status: r.status,
      kanbanStage: r.kanban_stage,
      surface: r.surface ?? 'legacy',
      location: r.location ?? '-',
      deviceProfile: r.device_profile ?? 'any',
      defectClass: r.defect_class ?? 'legacy',
      signature: r.signature ? redact(String(r.signature)) : null,
      occurrences: Number(r.occurrence_count ?? 1),
      firstSeenAt: r.first_seen_at ? new Date(r.first_seen_at).toISOString() : null,
      lastSeenAt: r.last_seen_at ? new Date(r.last_seen_at).toISOString() : null,
      diagnosis: r.diagnosis
        ? {
            status: r.diagnosis.status,
            verdict: r.diagnosis.verdict,
            summary: redact(String(r.diagnosis.summary ?? '')),
            suggestedFix: r.diagnosis.status === 'grounded' ? redact(String(r.diagnosis.suggestedFix ?? '')) : '',
            citations: Array.isArray(r.diagnosis.citations) ? r.diagnosis.citations : [],
          }
        : null,
    });
  }

  const incidentsBySeverity: Record<string, typeof incidents> = {P0: [], P1: [], P2: [], P3: []};
  const incidentsBySurface: Record<string, typeof incidents> = {};
  for (const inc of incidents) {
    incidentsBySeverity[inc.severity].push(inc);
    incidentsBySurface[inc.surface] = [...(incidentsBySurface[inc.surface] ?? []), inc];
  }

  const openDecisionCards = cardsRes.rows.map(c => ({
    id: c.id,
    cardKey: c.card_key,
    title: redact(String(c.title ?? '')),
    route: c.route,
    stateId: c.state_id,
    summary: redact(String(c.summary ?? '')),
    minimalSteps: Array.isArray(c.minimal_steps) ? c.minimal_steps.map((s: unknown) => redact(String(s))) : [],
    apiObservation: c.api_observation ?? null,
    brdCitation: redact(String(c.brd_citation ?? '')),
    choices: Array.isArray(c.choices) ? c.choices : [],
    status: c.status,
  }));

  const quarantineSummary: Record<string, number> = {quarantined: 0, verifying: 0, verified: 0, promoted: 0, rejected: 0};
  for (const r of quarantineRes.rows) quarantineSummary[r.status] = r.count;

  const flutterErrorRoutes = ledger.items.filter(i => i.catalogKind === 'flutter-route' && i.status === 'error').map(i => i.itemKey);
  const apiDefect5xxOps = ledger.items.filter(i => i.catalogKind === 'api-op' && i.status === '5xx').map(i => i.itemKey);
  const apiErrorOps = ledger.items.filter(i => i.catalogKind === 'api-op' && i.status === 'error').map(i => i.itemKey);

  const generatedAt = new Date().toISOString();
  const report = {
    schema: 'testingagent.handoff.v1' as const,
    generatedAt,
    project: {id: projectId, name},
    coverage: ledger.summary,
    openIncidentsCount: incidents.length,
    incidentsBySeverity,
    incidentsBySurface,
    openDecisionCardsCount: openDecisionCards.length,
    openDecisionCards,
    quarantineSummary,
    coverageGaps: {
      flutterErrorRoutes,
      apiDefect5xxOps,
      apiErrorOps,
    },
  };

  const lines: string[] = [
    `# QA Handoff & Gap Report — ${name}`,
    '',
    `Generated: \`${generatedAt}\``,
    '',
    '## Executive Summary',
    '',
    `- **Open confirmed incidents:** ${incidents.length} (P0: ${incidentsBySeverity.P0.length}, P1: ${incidentsBySeverity.P1.length}, P2: ${incidentsBySeverity.P2.length}, P3: ${incidentsBySeverity.P3.length})`,
    `- **Open owner decision cards:** ${openDecisionCards.length}`,
    `- **Quarantined tests:** ${quarantineSummary.quarantined} quarantined, ${quarantineSummary.verified} verified (3/3), ${quarantineSummary.promoted} promoted`,
    '',
    '## Coverage Ledger',
    '',
    '| Surface | Total | Covered | Coverage | Breakdown |',
    '| --- | ---: | ---: | ---: | --- |',
    `| Flutter Routes | ${ledger.summary.flutterRoutes.total} | ${ledger.summary.flutterRoutes.covered} | ${ledger.summary.flutterRoutes.pct}% | clean=${ledger.summary.flutterRoutes.clean}, error=${ledger.summary.flutterRoutes.error}, redirected=${ledger.summary.flutterRoutes.redirected}, requires-extra=${ledger.summary.flutterRoutes.requiresExtra}, uncovered=${ledger.summary.flutterRoutes.uncovered} |`,
    `| API Operations | ${ledger.summary.apiOps.total} | ${ledger.summary.apiOps.covered} | ${ledger.summary.apiOps.pct}% | 2xx=${ledger.summary.apiOps.ok2xx}, redirected=${ledger.summary.apiOps.redirected}, 4xx=${ledger.summary.apiOps.validated4xx}, 5xx=${ledger.summary.apiOps.defect5xx}, error=${ledger.summary.apiOps.error}, skipped=${ledger.summary.apiOps.skipped}, uncovered=${ledger.summary.apiOps.uncovered} |`,
    `| Web Routes | ${ledger.summary.webRoutes.total} | ${ledger.summary.webRoutes.covered} | ${ledger.summary.webRoutes.pct}% | error=${ledger.summary.webRoutes.error}, skipped=${ledger.summary.webRoutes.skipped}, uncovered=${ledger.summary.webRoutes.uncovered} |`,
    '',
    '## Open Confirmed Incidents',
    '',
  ];

  if (!incidents.length) {
    lines.push('No open confirmed incidents.');
    lines.push('');
  } else {
    for (const sev of SEVERITY_ORDER) {
      const group = incidentsBySeverity[sev];
      if (!group.length) continue;
      lines.push(`### ${sev} (${group.length})`);
      lines.push('');
      for (const inc of group) {
        lines.push(`- **[${inc.surface}]** \`${inc.location}\` (${inc.defectClass}, stage: \`${inc.kanbanStage}\`, seen ${inc.occurrences}x): ${inc.title}`);
        if (inc.diagnosis?.summary) {
          lines.push(`  - Diagnosis (${inc.diagnosis.status}/${inc.diagnosis.verdict}): ${inc.diagnosis.summary}`);
        }
        if (inc.diagnosis?.suggestedFix) {
          lines.push(`  - Suggested fix: ${inc.diagnosis.suggestedFix}`);
        }
      }
      lines.push('');
    }
  }

  lines.push('## Open Owner Decision Cards');
  lines.push('');
  if (!openDecisionCards.length) {
    lines.push('No open decision cards.');
    lines.push('');
  } else {
    for (const card of openDecisionCards) {
      lines.push(`### ${card.title}`);
      lines.push(`- **Route:** \`${card.route}\` | **Status:** \`${card.status}\` | **BRD Citation:** ${card.brdCitation}`);
      lines.push(`- **Summary:** ${card.summary}`);
      if (card.apiObservation) {
        lines.push(`- **API Observation:** \`${card.apiObservation.method} ${card.apiObservation.path}\` -> HTTP ${card.apiObservation.status}`);
      }
      if (card.minimalSteps.length) {
        lines.push(`- **Minimal Steps:** ${card.minimalSteps.join(' -> ')}`);
      }
      lines.push('');
    }
  }

  if (apiDefect5xxOps.length || flutterErrorRoutes.length || apiErrorOps.length) {
    lines.push('## Coverage Defects & Errors');
    lines.push('');
    if (apiDefect5xxOps.length) {
      lines.push(`- **API 5xx operations (${apiDefect5xxOps.length}):** ${apiDefect5xxOps.slice(0, 25).map(op => `\`${op}\``).join(', ')}`);
    }
    if (apiErrorOps.length) {
      lines.push(`- **API transport/error operations (${apiErrorOps.length}):** ${apiErrorOps.slice(0, 25).map(op => `\`${op}\``).join(', ')}`);
    }
    if (flutterErrorRoutes.length) {
      lines.push(`- **Flutter error routes (${flutterErrorRoutes.length}):** ${flutterErrorRoutes.slice(0, 25).map(r => `\`${r}\``).join(', ')}`);
    }
    lines.push('');
  }

  return {markdown: lines.join('\n'), report};
}

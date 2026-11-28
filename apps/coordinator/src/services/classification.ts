import type pg from 'pg';
import {DEFAULT_CLASSIFICATION, classificationSettingsSchema, classifyDefect, triageActionFor, type ClassificationSettings, type FailureCategory} from '../../../../packages/contracts/src/index.ts';

type Q = pg.Pool | pg.PoolClient;

export async function classificationSettings(db: Q): Promise<ClassificationSettings> {
  const raw = (await db.query("SELECT value FROM settings WHERE key='classification'")).rows[0]?.value;
  const parsed = classificationSettingsSchema.safeParse(raw);
  return parsed.success ? {...DEFAULT_CLASSIFICATION, ...parsed.data, actions: {...DEFAULT_CLASSIFICATION.actions, ...parsed.data.actions}} : DEFAULT_CLASSIFICATION;
}

/**
 * Automatic first-pass classification of a finding. An owner's manual classification is never overwritten, and a
 * paused classifier leaves new findings unclassified. Actions only label the finding — nothing is hidden or deleted.
 */
export async function autoClassifyIncident(db: Q, incidentId: string, defectClass: string | null | undefined, settings?: ClassificationSettings) {
  const s = settings ?? (await classificationSettings(db));
  if (s.paused) return undefined;
  const category = classifyDefect(defectClass);
  const action = triageActionFor(category, s);
  await db.query("UPDATE incidents SET classification=$2, triage_action=$3, classified_by='auto' WHERE id=$1 AND classified_by IS DISTINCT FROM 'owner'", [incidentId, category, action]);
  return {category, action};
}

export async function classifyIncidentByOwner(db: Q, incidentId: string, category: FailureCategory) {
  const action = triageActionFor(category, await classificationSettings(db));
  const r = await db.query("UPDATE incidents SET classification=$2, triage_action=$3, classified_by='owner', updated_at=now() WHERE id=$1 RETURNING id", [incidentId, category, action]);
  return r.rowCount ? {category, action} : undefined;
}

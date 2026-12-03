import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {campaignPolicySchema, campaignTriggerKey} from '../../../../packages/contracts/src/campaigns.ts';
import {isLoopbackKind} from '../../../../packages/contracts/src/environment.ts';
import {admin} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import {CampaignError, createCampaign} from '../services/campaigns.ts';
import type {Deps} from './types.ts';

/** W10 X2.4 campaign routes (admin): manual trigger, policies (build-ready / nightly / manual), listing and detail. */
const manualSchema = z.object({projectId: z.uuid(), spec: z.unknown(), policyId: z.uuid().optional(), requestId: z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/).optional()}).strict();
const policyBodySchema = z.object({projectId: z.uuid(), policy: z.unknown()}).strict();
const asHttp = (e: unknown) => (e instanceof CampaignError ? Object.assign(Error(e.message), {statusCode: e.statusCode}) : e);

export async function campaignRoutes(app: FastifyInstance, {db, events}: Deps) {
  app.post('/api/v1/campaigns', async (req: any) => {
    admin(req);
    const body = manualSchema.parse(req.body ?? {});
    let spec = body.spec;
    if (body.policyId && spec === undefined) {
      const p = (await db.query('SELECT spec FROM campaign_policies WHERE id=$1 AND project_id=$2', [body.policyId, body.projectId])).rows[0];
      if (!p) throw Object.assign(Error('Unknown campaign policy'), {statusCode: 404});
      spec = p.spec;
    }
    try {
      return await createCampaign(db, {projectId: body.projectId, policyId: body.policyId ?? null, trigger: 'manual',
        triggerKey: campaignTriggerKey('manual', {requestId: body.requestId ?? crypto.randomUUID()}), spec}, 'admin', events);
    } catch (e) {
      throw asHttp(e);
    }
  });

  app.post('/api/v1/campaign-policies', async (req: any) => {
    admin(req);
    const {projectId, policy: raw} = policyBodySchema.parse(req.body ?? {});
    const policy = campaignPolicySchema.parse(raw);
    const env = (await db.query('SELECT id, kind FROM environments WHERE project_id=$1 AND name=$2', [projectId, policy.spec.environment])).rows[0];
    if (!env) throw Object.assign(Error(`Unknown environment ${policy.spec.environment}`), {statusCode: 400});
    if (!isLoopbackKind(env.kind)) throw Object.assign(Error('Campaign policies are accepted only for synthetic lanes (environment kind local or qa)'), {statusCode: 403});
    const r = await db.query(
      `INSERT INTO campaign_policies(id,project_id,environment_id,name,enabled,triggers,nightly_hour_utc,spec) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT(project_id,name) DO UPDATE SET environment_id=excluded.environment_id,enabled=excluded.enabled,triggers=excluded.triggers,
         nightly_hour_utc=excluded.nightly_hour_utc,spec=excluded.spec,updated_at=now() RETURNING *`,
      [crypto.randomUUID(), projectId, env.id, policy.name, policy.enabled, policy.triggers, policy.nightlyHourUtc ?? null, policy.spec]);
    await audit(db, 'admin', 'campaign-policy.upserted', policy.name, {projectId, triggers: policy.triggers, enabled: policy.enabled});
    return r.rows[0];
  });

  app.get('/api/v1/campaigns', async (req: any) => {
    admin(req);
    const projectId = z.uuid().parse(req.query?.projectId);
    return (await db.query('SELECT id,trigger,trigger_key,platform,build_family,arm,budget_device_minutes,slot_minutes,plan,status,reward,reason,created_at,finished_at FROM campaigns WHERE project_id=$1 ORDER BY created_at DESC LIMIT 50', [projectId])).rows;
  });

  app.get('/api/v1/campaigns/:id', async (req: any) => {
    admin(req);
    const id = z.uuid().parse(req.params.id);
    const campaign = (await db.query('SELECT * FROM campaigns WHERE id=$1', [id])).rows[0];
    if (!campaign) throw Object.assign(Error('Unknown campaign'), {statusCode: 404});
    const slots = (await db.query('SELECT * FROM campaign_slots WHERE campaign_id=$1 ORDER BY ordinal', [id])).rows;
    const stages = (await db.query('SELECT * FROM campaign_stages WHERE campaign_id=$1 ORDER BY created_at', [id])).rows;
    return {campaign, slots, stages};
  });

  app.post('/api/v1/campaigns/:id/cancel', async (req: any) => {
    admin(req);
    const id = z.uuid().parse(req.params.id);
    const slots = await db.query("UPDATE campaign_slots SET status='cancelled',finished_at=now() WHERE campaign_id=$1 AND status='planned'", [id]);
    await db.query("UPDATE campaigns SET status='cancelled',updated_at=now(),finished_at=now() WHERE id=$1 AND status IN ('planned','running')", [id]);
    await audit(db, 'admin', 'campaign.cancelled', id, {plannedSlotsCancelled: slots.rowCount});
    return {ok: true, plannedSlotsCancelled: slots.rowCount};
  });
}

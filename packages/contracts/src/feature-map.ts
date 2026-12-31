import {z} from 'zod';
import {routePrefixScore, type TargetSkill} from './target-knowledge.ts';

/**
 * M8 Phase 8B: Declarative User-Facing Feature Map & Skill/Catalog Drift Auditor.
 *
 * Gives engineers, non-technical teammates (Dashboard), and autonomous QA engines one shared
 * vocabulary mapping user-facing product features to UI routes, backing API prefixes, key UI
 * controls, BRD rules, and exploration missions — plus a deterministic CI guard that catches
 * stale or typoed route/API prefixes in `targets/<app>/skills/*.md`.
 */

export const FEATURE_AREAS = ['auth', 'commerce', 'messaging', 'live', 'vip', 'profile', 'admin', 'general'] as const;
export type FeatureArea = (typeof FEATURE_AREAS)[number];

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/);
const pathPrefix = z.string().regex(/^\/[A-Za-z0-9_./:{}-]{0,160}\*?$/);

export const featureMapEntrySchema = z.strictObject({
  id: slug,
  name: z.string().min(3).max(120),
  summary: z.string().min(8).max(320),
  area: z.enum(FEATURE_AREAS).default('general'),
  /** UI routes or prefixes (`/*` wildcard supported) belonging to this user-facing feature. */
  routes: z.array(pathPrefix).min(1).max(40),
  /** Backing backend/WebSocket API prefixes exercised by this feature. */
  apiPrefixes: z.array(pathPrefix).max(20).default([]),
  /** Human-visible controls or affordances that identify or unlock this feature. */
  keyControls: z.array(z.string().min(1).max(80)).max(16).default([]),
  /** Linked BRD rule keys (`UM-01`, `EC-07`, `VAT-2052`, etc.). */
  brdRuleIds: z.array(z.string().min(2).max(60)).max(12).default([]),
  /** Linked M6 exploration mission IDs. */
  missionIds: z.array(z.string().min(2).max(60)).max(10).default([]),
  /** Optional non-technical intent note for reviewers and agents. */
  ownerNotes: z.string().max(400).optional(),
});
export type FeatureMapEntry = z.infer<typeof featureMapEntrySchema>;

/** Resolve user-facing features matching a UI route or API location, ordered by specificity. */
export function resolveFeaturesForRoute(featureMap: FeatureMapEntry[] | undefined, routeOrApi: string): FeatureMapEntry[] {
  if (!Array.isArray(featureMap) || !featureMap.length || !routeOrApi) return [];
  return featureMap
    .map(feature => ({
      feature,
      score: Math.max(
        routePrefixScore(feature.routes, routeOrApi),
        routePrefixScore(feature.apiPrefixes, routeOrApi),
      ),
    }))
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || a.feature.id.localeCompare(b.feature.id))
    .map(x => x.feature);
}

/** Short, token-bounded feature context string for explorer/diagnose user prompts (<= 280 chars). */
export function formatFeatureContext(featureMap: FeatureMapEntry[] | undefined, routeOrApi: string, maxChars = 280): string | undefined {
  const matched = resolveFeaturesForRoute(featureMap, routeOrApi);
  if (!matched.length) return undefined;
  const f = matched[0];
  const parts = [`Feature: ${f.name} (${f.area}) — ${f.summary}`];
  if (f.keyControls.length) parts.push(`Key controls: ${f.keyControls.slice(0, 6).join(', ')}`);
  if (f.brdRuleIds.length) parts.push(`BRD: ${f.brdRuleIds.slice(0, 5).join(', ')}`);
  return parts.join(' | ').slice(0, maxChars);
}

export type SkillCatalogDriftFinding = {
  skill: string;
  file: string;
  prefix: string;
  kind: 'api' | 'route';
  reason: string;
};

const API_LIKE_PREFIX = /^\/(?:api\/|msg\/|chat\/|ws\/)/i;

/** Normalize a concrete or template path for deterministic prefix matching. */
function normPrefix(raw: string): string {
  return String(raw ?? '').toLowerCase().trim().split('?', 1)[0].replace(/\/+/g, '/');
}

/** True when a skill's declared prefix corresponds to at least one known catalog route/prefix. */
export function prefixMatchesCatalogItem(skillPrefix: string, catalogItem: string): boolean {
  const sp = normPrefix(skillPrefix);
  const ci = normPrefix(catalogItem);
  if (!sp || !ci) return false;
  // Direct forward match (skill prefix matches concrete catalog route/path).
  if (routePrefixScore([sp], ci) > 0) return true;
  // Reverse match (catalog declares a broader prefix like `/api/v1/ecommerce/` and skill declares `/api/v1/ecommerce/cart/`).
  if (routePrefixScore([ci], sp.replace(/\*$/, '')) > 0) return true;
  // Wildcard stem comparison (e.g. skill `/ecom-*` vs catalog `/ecom-home` or `/ecom-*`).
  if (sp.endsWith('*') && ci.startsWith(sp.slice(0, -1))) return true;
  if (ci.endsWith('*') && sp.startsWith(ci.slice(0, -1))) return true;
  return false;
}

/**
 * Collect every declared UI route and API prefix from a v2 project manifest (Feature Map, web seeds,
 * API auth/admin/IDOR/WS/service schemas, Flutter explorer oracles & missions) plus optional extra live catalog items.
 */
export function collectKnownCatalogPrefixes(projectConfig: any, extraCatalog: string[] = []): string[] {
  const items = new Set<string>(extraCatalog.filter(Boolean));
  const add = (v: unknown) => {
    if (typeof v === 'string' && v.trim().startsWith('/')) items.add(v.trim());
  };

  if (Array.isArray(projectConfig?.featureMap)) {
    for (const f of projectConfig.featureMap) {
      if (Array.isArray(f?.routes)) f.routes.forEach(add);
      if (Array.isArray(f?.apiPrefixes)) f.apiPrefixes.forEach(add);
    }
  }

  for (const t of Array.isArray(projectConfig?.targets) ? projectConfig.targets : []) {
    if (t?.kind === 'web') {
      add(t.basePath);
      if (Array.isArray(t.routeSeeds)) t.routeSeeds.forEach(add);
      if (Array.isArray(t.explorer?.allowedPathPrefixes)) t.explorer.allowedPathPrefixes.forEach(add);
    } else if (t?.kind === 'api') {
      add(t.schemaPath);
      add(t.auth?.loginPath);
      if (Array.isArray(t.adminPathPrefixes)) t.adminPathPrefixes.forEach(add);
      for (const s of Array.isArray(t.scenarios) ? t.scenarios : [])
        for (const step of [...(s?.given ?? []), ...(s?.when ?? []), ...(s?.then ?? [])]) add(typeof step?.path === 'string' ? step.path.split('?')[0].replace(/\{\{(\w+)\}\}/g, '{$1}') : undefined);
      for (const idor of Array.isArray(t.idor) ? t.idor : []) {
        add(idor?.list);
        add(idor?.detail);
        for (const w of Array.isArray(idor?.writes) ? idor.writes : []) add(w?.path);
      }
      for (const ws of Array.isArray(t.wsAuthEndpoints) ? t.wsAuthEndpoints : []) add(ws?.path);
      for (const ws of Array.isArray(t.websocketScenarios) ? t.websocketScenarios : []) add(ws?.path);
      for (const svc of Array.isArray(t.serviceSchemas) ? t.serviceSchemas : []) {
        if (typeof svc?.prefix === 'string') add(svc.prefix.endsWith('/') ? svc.prefix : svc.prefix + '/');
        add(svc?.schemaPath);
      }
    } else if (t?.kind === 'flutter') {
      const exp = t.explorer;
      if (Array.isArray(exp?.authRoutePrefixes)) exp.authRoutePrefixes.forEach(add);
      for (const o of Array.isArray(exp?.oracles) ? exp.oracles : []) {
        add(o?.routePattern);
        add(o?.path);
        add(o?.searchPath);
        add(o?.addToCartPath);
        add(o?.cartSummaryPath);
        add(o?.removeItemPathTemplate);
        add(o?.clearCartPath);
      }
      for (const m of Array.isArray(exp?.missions) ? exp.missions : []) {
        add(m?.entryRoute);
        add(m?.successRoutePattern);
        for (const r of Array.isArray(m?.reconcileChecks) ? m.reconcileChecks : []) {
          add(r?.apiPath);
          add(r?.uiRoutePattern);
        }
      }
    }
  }

  return [...items].sort();
}

/**
 * Deterministic CI skill-catalog drift check: every route/API prefix declared in `targets/<app>/skills/*.md`
 * must match at least one known route or API prefix from the target's manifest/Feature Map/catalog.
 * Catches stale or typoed prose prefixes (e.g. `/api/v1/ecom/` when live routes use `/api/v1/ecommerce/`).
 */
export function auditSkillCatalogDrift(
  skills: Pick<TargetSkill, 'name' | 'file' | 'routes'>[],
  knownCatalog: string[],
): SkillCatalogDriftFinding[] {
  if (!knownCatalog.length) return [];
  const findings: SkillCatalogDriftFinding[] = [];
  for (const s of skills) {
    for (const prefix of s.routes ?? []) {
      const matched = knownCatalog.some(item => prefixMatchesCatalogItem(prefix, item));
      if (!matched) {
        const kind = API_LIKE_PREFIX.test(prefix) ? 'api' : 'route';
        findings.push({
          skill: s.name,
          file: s.file,
          prefix,
          kind,
          reason: `Skill "${s.name}" declares ${kind} prefix "${prefix}" that matches no known route or API prefix in the project catalog/Feature Map.`,
        });
      }
    }
  }
  return findings;
}

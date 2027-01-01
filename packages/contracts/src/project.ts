import {repoTestsSchema} from './code-tests.ts';
import {z} from 'zod';
import {benchSchema, testTypeKeySchema} from './test-types.ts';
import {investigationRecipeSchema} from './investigation.ts';
import {flutterExplorerConfigSchema} from './mobile-explore.ts';
import {featureMapEntrySchema} from './feature-map.ts';
import {isAllowlistedPackage} from './android.ts';
import {environmentSchema, isLoopbackHost, isLoopbackKind, matchHostRule} from './environment.ts';
import {engineSchema} from './engines.ts';
import {projectSchema} from './legacy.ts';
import {severitySchema, surfaceSchema} from './incident.ts';
import {apiScenariosSchema} from './api-scenario.ts';
import {apiSecuritySchema} from './api-security.ts';
import {apiLoadSchema} from './api-load.ts';
import {apiFaultsSchema} from './api-faults.ts';
import {apiOperationsSchema} from './api-operations.ts';
import {webCompareSchema} from './web-compare.ts';
import {scheduleSchema} from './schedule.ts';

/** Repository reference: a named workspace root (worker config) plus a relative path. Never absolute in Git. */
export const repoRefSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
  workspace: z.string().regex(/^[A-Za-z0-9_-]+$/),
  path: z.string().min(1).refine(p => !p.startsWith('/') && !p.split(/[\\/]/).includes('..'), 'Repository path must be relative without ..'),
  /** How the repository's own tests, coverage and migrations run (`code-tests` engine). */
  tests: repoTestsSchema.optional(),
});

const packageName = z.string().refine(isAllowlistedPackage, 'Android package is not allowlisted');
const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/);
const wsField = z.string().regex(/^(?!__proto__$|constructor$|prototype$)[A-Za-z_][A-Za-z0-9_]{0,49}$/);
const wsEvent = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,49}$/);
export const websocketScenarioSchema = z.strictObject({
  id,
  path: z.string().regex(/^\/(?!\/)[A-Za-z0-9_/-]+$/).max(240),
  identityClaim: wsField,
  send: z.strictObject({type: wsEvent, recipient: wsField, text: wsField, trace: wsField})
    .refine(s => new Set(['type', s.recipient, s.text, s.trace]).size === 4, 'Message fields must be distinct'),
  receive: z.strictObject({
    acknowledgement: wsEvent, message: wsEvent, delivered: wsEvent, messageId: wsField, status: wsField,
  }),
  heartbeat: z.strictObject({request: wsEvent, response: wsEvent, nonce: wsField.refine(s => s !== 'type')}),
  timeoutMs: z.number().int().min(500).max(65000).default(12000),
});
/** `resourceLeases` is added by the coordinator (`fixtureLeases`). */
export const websocketScenarioInputSchema = z.strictObject({scenario: id, resourceLeases: z.array(z.unknown()).max(8).optional()});
export type WebsocketScenario = z.infer<typeof websocketScenarioSchema>;

export const webTargetSchema = z.object({
  kind: z.literal('web'), id, environment: z.string(),
  basePath: z.string().startsWith('/').default('/'),
  viewports: z.array(z.string()).default(['web-desktop', 'web-laptop', 'web-tablet', 'web-mobile']),
  routeSeeds: z.array(z.string().startsWith('/')).default([]),
  /** Addresses that lead to nothing (an unknown product, a wrong link). Page checks open them to test the error page; 404 is right there. */
  missingRoutes: z.array(z.string().startsWith('/')).max(50).optional(),
  /**
   * Pages of one record, whose address holds an id that differs per run (`/orders/:id`). Page checks open the page `from`,
   * then the first `limit` links on it that match `pattern`; `:name` stands for one path part.
   */
  detailRoutes: z.array(z.strictObject({
    from: z.string().startsWith('/'),
    pattern: z.string().regex(/^\/[^?#]*\/:[a-zA-Z]+(?:\/|$)/, 'A detail address needs a part such as /:id'),
    limit: z.number().int().min(1).max(5).default(1),
    /** For a list whose rows are buttons, not links: part of the button's name. Those buttons are pressed, so name only ones that open the page. */
    button: z.string().min(2).max(80).optional(),
  })).max(40).optional(),
  /**
   * Other origins that belong to the app itself, such as an API on its own port. The browser may call them and their
   * 4xx/5xx responses count as findings. Correlation headers are not sent there (they would change CORS behaviour).
   */
  firstPartyOrigins: z.array(z.url()).max(5).optional(),
  /** Health addresses for smoke testing: paths of the app, or full addresses at one of its `firstPartyOrigins`. */
  health: z.array(z.union([z.string().regex(/^\/(?!\/)/), z.url()])).max(10).optional(),
  scenariosDir: z.string().optional(),
  /**
   * `session: 'tab'` is for apps that keep the session in the tab (sessionStorage) or rotate refresh tokens: every browser
   * context signs in itself and nothing is saved. The default signs in once and reuses cookies and localStorage.
   */
  auth: z.object({role: z.string(), loginScenario: z.string(), session: z.enum(['saved', 'tab']).optional()}).optional(),
  explorer: z.object({
    enabled: z.boolean().default(false),
    maxSteps: z.number().int().min(1).max(25).default(20),
    maxMinutes: z.number().int().min(1).max(30).default(10),
    allowedPathPrefixes: z.array(z.string()).default(['/']),
    denyActionPattern: z.string().default('delete|remove|ban|suspend|logout|sign out|payout|refund|approve|reject|publish|send|block'),
    allowedThirdPartyOrigins: z.array(z.url()).default([]),
    /** What `{{test:phone}}` types here, when the app accepts only its own country's numbers. Default: a US number reserved for fiction. */
    testPhone: z.string().regex(/^\+?[0-9][0-9 ()-]{5,19}$/).optional(),
  }).default({enabled: false, maxSteps: 20, maxMinutes: 10, allowedPathPrefixes: ['/'], denyActionPattern: 'delete|remove|ban|suspend|logout|sign out|payout|refund|approve|reject|publish|send|block', allowedThirdPartyOrigins: []}),
  /** In-page quality checks inside the existing browser session: axe-core, Core Web Vitals, passive headers/cookies. */
  quality: z.object({axe: z.enum(['off', 'first-viewport', 'all']).default('first-viewport'), vitals: z.boolean().default(true), headers: z.boolean().default(true), content: z.boolean().optional()}).optional(),
  /** Approved pictures, other browsers and other languages; see web-compare.ts. */
  compare: webCompareSchema.optional(),
});
/**
 * Declarative sign-in recipes (replace app-specific auth code in the engines). Template values may use
 * {{email}}, {{password}}, {{username}} and {{identifier}}, filled from the account resolved in OpenBao.
 */
const templateValue = z.string().max(200);
export const authRecipeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('bearer-json'),
    loginPath: z.string().startsWith('/'),
    /** Roles that sign in at another address, e.g. platform staff. */
    roleLoginPaths: z.record(z.string(), z.string().startsWith('/')).default({}),
    body: z.record(z.string(), templateValue),
    /** Dotted JSON paths tried in order for the access token. */
    tokenPaths: z.array(z.string().regex(/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/)).min(1).default(['access', 'token', 'access_token']),
    successStatuses: z.array(z.number().int().min(200).max(299)).default([200]),
  }),
  z.object({
    kind: z.literal('form-cookie'),
    loginPath: z.string().startsWith('/'),
    fields: z.record(z.string(), templateValue),
    cookieName: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  }),
  /**
   * Cookie session with a CSRF token, as Laravel, Django and Rails web apps use it: a page visit hands out the token in a
   * readable cookie, the sign-in sends it back in a header, and every later write needs the cookies and the header.
   */
  z.object({
    kind: z.literal('session-csrf'),
    /** A public page whose answer sets the CSRF cookie. */
    primePath: z.string().startsWith('/'),
    loginPath: z.string().startsWith('/'),
    roleLoginPaths: z.record(z.string(), z.string().startsWith('/')).default({}),
    body: z.record(z.string(), templateValue),
    cookieName: z.string().regex(/^[A-Za-z0-9_.-]+$/),
    csrfCookie: z.string().regex(/^[A-Za-z0-9_.-]+$/).default('XSRF-TOKEN'),
    csrfHeader: z.string().regex(/^[A-Za-z0-9-]+$/).default('X-XSRF-TOKEN'),
  }),
  z.object({
    kind: z.literal('api-key'),
    header: z.string().regex(/^[A-Za-z0-9-]+$/),
    /** Account field in OpenBao holding the key. */
    accountField: z.string().default('apiKey'),
    prefix: z.string().max(20).default(''),
  }),
]);
export type AuthRecipe = z.infer<typeof authRecipeSchema>;

/**
 * Client call-site analyzers by stack, not by app. Legacy `admin`/`flutter` kinds are accepted and normalized
 * (see normalizeClient) so registered Phase A manifests keep working.
 */
/** Optional stable label used in probe identities (keeps incident deduplication across manifest edits). */
const analyzerLabel = z.string().regex(/^[a-z0-9][a-z0-9:-]{0,40}$/).optional();
export const clientAnalyzerSchema = z.discriminatedUnion('kind', [
  z.object({repo: z.string(), kind: z.literal('ts-http'), label: analyzerLabel, dirs: z.array(z.string()).min(1).default(['src']), pathPrefix: z.string().startsWith('/').default('/api/'),
    /** Set when the HTTP client adds this in front of every path in the code. */
    basePath: z.string().optional()}),
  z.object({repo: z.string(), kind: z.literal('dart-http'), label: analyzerLabel, files: z.array(z.string()).min(1), constantPrefix: z.string().regex(/^\w*$/).default(''), basePath: z.string().default('')}),
  z.object({repo: z.string(), kind: z.literal('openapi-client'), label: analyzerLabel, spec: z.string()}),
  z.object({repo: z.string(), kind: z.literal('admin')}),
  z.object({repo: z.string(), kind: z.literal('flutter')}),
]);
export type ClientAnalyzer = z.infer<typeof clientAnalyzerSchema>;
/** Legacy kinds carried the first Phase A target's layout implicitly; they now map to the generic analyzers with those defaults. */
export function normalizeClient(c: ClientAnalyzer): Exclude<ClientAnalyzer, {kind: 'admin' | 'flutter'}> {
  if (c.kind === 'admin') return {repo: c.repo, kind: 'ts-http', label: 'admin', dirs: ['src/services/api'], pathPrefix: '/api/v1/'};
  if (c.kind === 'flutter') return {repo: c.repo, kind: 'dart-http', label: 'flutter', files: ['lib/api/endpoints.dart'], constantPrefix: 'kUrl', basePath: '/api/v1'};
  return c;
}

/** Field values an item of a listing must have; a list of values means one of them. */
const objectFilterSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]));

export const apiTargetSchema = z.object({
  kind: z.literal('api'), id, environment: z.string(),
  schemaPath: z.string().startsWith('/').default('/api/schema/'),
  committedSpecs: z.array(z.object({repo: z.string(), path: z.string()})).default([]),
  identities: z.array(z.enum(['anon', 'userA', 'userB', 'admin'])).default(['anon', 'userA', 'userB', 'admin']),
  /**
   * How to read an operation with no `security` and no global security. OpenAPI semantics say public (default).
   * Generators that cannot describe a custom auth class (e.g. drf-spectacular) omit `security` on protected views
   * and emit `[{}]` only where anonymous access is allowed; such targets set `protected` so anonymous probes run.
   */
  undeclaredSecurity: z.enum(['public', 'protected']).default('public'),
  fuzz: z.object({maxExamples: z.number().int().min(1).max(50).default(25), maxMinutes: z.number().int().min(1).max(30).default(10), excludePathRegex: z.string().optional()}).optional(),
  raceProbes: z.array(z.object({
    method: z.enum(['POST', 'PUT', 'PATCH']), path: z.string(), role: z.enum(['userA', 'userB']).default('userA'),
    body: z.unknown().optional(), parallel: z.number().int().min(2).max(20).default(10), maxSuccesses: z.number().int().min(0).default(1),
    rejectionStatuses: z.array(z.number().int().min(400).max(499).refine(n => ![401, 403, 429].includes(n))).min(1).max(8).optional(),
    balance: z.strictObject({
      path: z.string().regex(/^\/(?!\/)[A-Za-z0-9_/-]+$/),
      field: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.]{0,79}$/),
      decimalPlaces: z.number().int().min(0).max(4).default(0),
      seedMinor: z.number().int().safe(),
      minDeltaMinor: z.number().int().safe(),
      maxDeltaMinor: z.number().int().safe(),
    }).refine(b => b.minDeltaMinor <= b.maxDeltaMinor, 'Balance delta bounds are reversed').optional(),
  })).default([]),
  /** Written requirements as runnable scenarios; see api-scenario.ts. */
  scenarios: apiScenariosSchema.default([]),
  /** What the security test types need to know about the app; see api-security.ts. */
  security: apiSecuritySchema.optional(),
  /** What the load test types repeat, with their limits; see api-load.ts. */
  load: apiLoadSchema.optional(),
  /** What is broken on purpose, and what must still work; see api-faults.ts. */
  faults: apiFaultsSchema.optional(),
  /** How it is installed and upgraded, and what its log must say; see api-operations.ts. */
  operations: apiOperationsSchema.optional(),
  /** The web app that belongs to this API, for `page` steps of scenarios. Local and qa environments only. */
  pages: z.strictObject({
    environment: z.string(), basePath: z.string().startsWith('/').default('/'), firstPartyOrigins: z.array(z.string().url()).max(5).default([]),
    /** Reviewed sign-in script per role (`export login(page, {url, credentials})`), under targets/. */
    signIn: z.record(z.string(), z.string().regex(/^targets\/(?!.*\.\.)[A-Za-z0-9_./-]+\.mjs$/)).default({}),
  }).optional(),
  /** Client code whose API call sites are checked against the live schema (read-only). */
  clients: z.array(clientAnalyzerSchema).default([]),
  /** How test accounts sign in. Without a recipe, role-based probes report missing accounts instead of guessing. */
  auth: authRecipeSchema.optional(),
  /** Path prefixes of administrator-only API operations (authz escalates exposure there to P0). */
  adminPathPrefixes: z.array(z.string().startsWith('/')).default([]),
  /**
   * Private objects: the id comes from the owner's listing (`where` picks an item, `parent` first finds the record a nested
   * listing belongs to, `lister` is an account whose listing shows the owner's object when the owner has none), then every other account tries to read it. `writeMethod` also sends an empty write; `writes` sends
   * complete requests with the real id, on local environments only. In a body `{id}` and `{parent}` become the real ids and
   * `{item.field}` a field of the listed object. `itemsField` names a listing kept under another name than items or results.
   */
  idor: z.array(z.object({list: z.string().startsWith('/'), detail: z.string().startsWith('/'), idField: z.string().optional(), writeMethod: z.enum(['PATCH', 'PUT']).optional(),
    where: objectFilterSchema.optional(), itemsField: z.string().optional(),
    parent: z.object({param: z.string().min(1), list: z.string().startsWith('/'), idField: z.string().optional(), where: objectFilterSchema.optional()}).optional(),
    writes: z.array(z.object({method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']), path: z.string().startsWith('/'), body: z.record(z.string(), z.unknown()).optional(),
      idempotencyHeader: z.string().regex(/^[A-Za-z0-9-]+$/).optional(), label: z.string().max(40).optional()})).max(20).optional(),
    owner: z.string().optional(), lister: z.string().optional(), other: z.string().optional(), others: z.array(z.string()).max(10).optional()})).default([]),
  /** Error codes of refusals that concern the whole account (for example an unchecked phone number): they never count as an ownership check. */
  blanketRefusals: z.array(z.string().min(3)).default([]),
  /**
   * Operations a role must be refused. Path parameters get placeholder ids; `writes` also sends empty POST, PUT, PATCH
   * and DELETE requests (only where the environment allows mutating HTTP, never on production).
   */
  accessRules: z.array(z.object({role: z.string(), refused: z.array(z.string().startsWith('/')).min(1),
    except: z.array(z.string().startsWith('/')).default([]), writes: z.boolean().default(false)})).default([]),
  wsAuthEndpoints: z.array(z.object({name: z.string(), path: z.string().startsWith('/')})).default([]),
  websocketScenarios: z.array(websocketScenarioSchema).max(10)
    .refine(list => new Set(list.map(s => s.id)).size === list.length, 'WebSocket scenario IDs must be unique').default([]),
  adminBasePath: z.string().startsWith('/').optional(),
  /** Pages with API documentation that anyone may read on purpose, with the reason. Every other one found is a finding. */
  publicApiDocs: z.array(z.strictObject({path: z.string().startsWith('/').max(200), reason: z.string().min(10).max(300)})).max(10).default([]),
  /** Where stored files are served, for the checks that nobody can list or change them without signing in. */
  storagePath: z.string().regex(/^\/(?!\/)[A-Za-z0-9_./-]*\/$/).default('/media/'),
  /** Additional services behind the same origin: call sites under `prefix` are checked against that schema (prefix stripped). */
  serviceSchemas: z.array(z.object({prefix: z.string().regex(/^\/[a-z0-9-]+$/), schemaPath: z.string().startsWith('/')})).default([]),
  composeRepo: z.string().optional(),
  composeFile: z.string().optional(),
});
export const websocketTargetSchema = z.object({
  kind: z.literal('websocket'), id, environment: z.string(),
  endpoints: z.array(z.object({name: z.string(), path: z.string().startsWith('/'), auth: z.enum(['query-token', 'header', 'cookie'])})).min(1),
});
export const flutterTargetSchema = z.object({
  kind: z.literal('flutter'), id, environment: z.string(), repo: z.string(),
  sdkVersion: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
  androidPlatforms: z.array(z.enum(['android-arm', 'android-arm64', 'android-x64'])).min(1).optional(),
  flavors: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), z.object({packageName, entrypoint: z.string()})).refine(f => Object.keys(f).length > 0, 'At least one flavor is required'),
  buildOverlay: z.object({
    patch: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
    /** Reviewed files copied into the staged checkout; `{flavor}` in `to` is replaced. Sources must live under targets/. */
    files: z.array(z.object({from: z.string(), to: z.string().regex(/^(?!\/)(?!.*\.\.)[A-Za-z0-9_./{}-]+$/), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional()})).max(20).default([]),
  }).optional(),
  dotenv: z.object({mode: z.enum(['synthetic', 'synthetic+overlay']).default('synthetic'), overlayRef: z.string().optional()}).default({mode: 'synthetic'}),
  matrix: z.object({profiles: z.array(z.string()).default([]), textScales: z.array(z.number().min(0.5).max(3)).default([1, 1.3]), keyboard: z.boolean().default(true), harness: z.string().optional(),
    /** Capture one PNG per case (harness writes TA__<screen>__<profile>__<scale>__<variant>.png) for visual UX review. */
    screenshots: z.boolean().default(false)}).optional(),
  screenRegistry: z.string().optional(),
  widgetJourneys: z.array(z.strictObject({
    id, files: z.array(z.string().regex(/^test\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+_test\.dart$/)).min(1).max(8),
  })).max(20).refine(rows => new Set(rows.map(r => r.id)).size === rows.length, 'Widget journey IDs must be unique').default([]),
  maestroFlowsDir: z.string().optional(),
  deepLinks: z.object({schemes: z.array(z.string()), hosts: z.array(z.string())}).default({schemes: [], hosts: []}),
  explorer: flutterExplorerConfigSchema.optional(),
});
export const targetSchema = z.discriminatedUnion('kind', [webTargetSchema, apiTargetSchema, websocketTargetSchema, flutterTargetSchema]);
export type TargetConfig = z.infer<typeof targetSchema>;

export const jobTemplateSchema = z.object({
  engine: engineSchema, target: z.string().optional(), environment: z.string(), input: z.record(z.string(), z.unknown()).default({}),
});

/**
 * Spec Sheet (Manifest v2 extension). `stackTags` select static checks and micro-skills; `invariants` are the
 * owner's critical rules handed to diagnosis and repair; `suppressions` record intentional behaviour so known
 * non-bugs stop recurring as noise — each one carries who approved it, when, and why, and may expire.
 */
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/);
export const stackTagSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/);
export const invariantSchema = z.object({
  id: slug,
  statement: z.string().min(10).max(500),
  surfaces: z.array(surfaceSchema).default([]),
  severity: severitySchema.default('P1'),
});
export const suppressionSchema = z.object({
  id: slug,
  match: z.object({
    surface: surfaceSchema.optional(),
    defectClass: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
    /** Exact probe location, or a pattern where `*` matches any run of characters. */
    location: z.string().min(1).max(300),
    deviceProfile: z.string().max(80).optional(),
  }),
  reason: z.string().min(20).max(500),
  approvedBy: z.string().min(2).max(80),
  approvedAt: z.iso.date(),
  expiresAt: z.iso.date().optional(),
});
export type Suppression = z.infer<typeof suppressionSchema>;

/** The active suppression matching a failed probe, if any. */
export function matchSuppression(list: Suppression[] | undefined, probe: {surface: string; location: string; deviceProfile: string; defectClass: string}, today = new Date().toISOString().slice(0, 10)) {
  const glob = (pattern: string) => new RegExp('^' + pattern.split('*').map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return (list ?? []).find(s => (!s.expiresAt || s.expiresAt >= today) && s.match.defectClass === probe.defectClass &&
    (!s.match.surface || s.match.surface === probe.surface) && (!s.match.deviceProfile || s.match.deviceProfile === probe.deviceProfile) &&
    glob(s.match.location).test(probe.location));
}

export const projectV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    name: z.string().min(1).max(120),
    repos: z.array(repoRefSchema).default([]),
    environments: z.array(environmentSchema).min(1),
    targets: z.array(targetSchema).default([]),
    suites: z.record(z.string(), z.array(jobTemplateSchema)).default({}),
    repairPolicy: z.enum(['report', 'branch', 'integrate']).default('report'),
    autoRepair: z.literal(false).default(false),
    /** Scan tuning: regexes of vendored/binary paths excluded from secret scanning (findings are dropped, not hidden in reports). */
    scanning: z.object({secretExcludePaths: z.array(z.string()).default([]), apkExcludePaths: z.array(z.string()).default([])}).default({secretExcludePaths: [], apkExcludePaths: []}),
    requirements: z.string().max(10000).optional(),
    stackTags: z.array(stackTagSchema).max(20).default([]),
    /** M7 target knowledge (SkillTree + Hermes memory), repo-relative under `targets/`; confined again at load time. */
    knowledge: z.strictObject({
      memoryFile: z.string().regex(/^targets\/[A-Za-z0-9_./-]{1,180}\.md$/).refine(p => !p.includes('..'), 'no ..').optional(),
      skillsDir: z.string().regex(/^targets\/[A-Za-z0-9_./-]{1,180}$/).refine(p => !p.includes('..'), 'no ..').optional(),
    }).optional(),
    /** M8 user-facing Feature Map: maps product features to routes, backing API prefixes, key UI controls, BRD rules & missions. */
    featureMap: z.array(featureMapEntrySchema).max(60).default([]),
    invariants: z.array(invariantSchema).max(100).default([]),
    suppressions: z.array(suppressionSchema).max(200).default([]),
    investigations: z.array(investigationRecipeSchema).max(40).default([]),
    /** 24/7 cadences (A5). Runtime state lives in the coordinator's schedules table. */
    schedules: z.array(scheduleSchema).max(30).default([]),
    /** Set on bench fixtures only: planted defects per test type, or the clean twin. */
    bench: benchSchema.optional(),
    /** Test types that make no sense for this project, each with the reason. */
    notApplicableTestTypes: z.record(testTypeKeySchema, z.string().min(10).max(300)).optional(),
  })
  .superRefine((project, ctx) => {
    const envs = new Set(project.environments.map(e => e.name));
    if (envs.size !== project.environments.length) ctx.addIssue({code: 'custom', message: 'Environment names must be unique', path: ['environments']});
    const targets = new Set<string>();
    for (const [i, t] of project.targets.entries()) {
      if (targets.has(t.id)) ctx.addIssue({code: 'custom', message: 'Target ids must be unique', path: ['targets', i, 'id']});
      targets.add(t.id);
      if (!envs.has(t.environment)) ctx.addIssue({code: 'custom', message: `Unknown environment ${t.environment}`, path: ['targets', i, 'environment']});
      const env = project.environments.find(e => e.name === t.environment);
      if (t.kind === 'api') {
        const web = t.pages && project.environments.find(e => e.name === t.pages!.environment);
        const refuse = (message: string) => ctx.addIssue({code: 'custom', message, path: ['targets', i, 'pages']});
        if (t.pages && !web) refuse(`Unknown environment ${t.pages.environment}`);
        if (web && (!isLoopbackKind(web.kind) || web.kind !== env?.kind)) refuse('Pages need a local or qa environment of the same kind as the API');
        for (const o of t.pages?.firstPartyOrigins ?? [])
          if (!isLoopbackHost(new URL(o).hostname) || web && matchHostRule(o, web.forbiddenExternalHosts)) refuse(`${new URL(o).host} cannot be a first-party origin here`);
        if (!t.pages && t.scenarios.some(s => [...s.given, ...s.when, ...s.then].some(x => 'page' in x) || s.suite === 'form-validation' && !s.untested) || !t.pages && t.faults?.network) refuse('Scenarios with a `page` step and network faults need `pages`');
      }
      if (t.kind !== 'web' || !env) continue;
      for (const a of t.health ?? [])
        if (![env.origin, ...(t.firstPartyOrigins ?? [])].some(o => new URL(o).origin === new URL(a, env.origin).origin))
          ctx.addIssue({code: 'custom', message: `Health address ${a} belongs to no origin of the target`, path: ['targets', i, 'health']});
      for (const origin of [...(t.firstPartyOrigins ?? []), ...t.explorer.allowedThirdPartyOrigins])
        if (matchHostRule(origin, env.forbiddenExternalHosts))
          ctx.addIssue({code: 'custom', message: `Allowed origin ${new URL(origin).host} is a forbidden host of ${env.name}`, path: ['targets', i]});
      if (isLoopbackHost(new URL(env.origin).hostname) && t.firstPartyOrigins?.some(o => !isLoopbackHost(new URL(o).hostname)))
        ctx.addIssue({code: 'custom', message: 'First-party origins of a loopback environment must be loopback', path: ['targets', i, 'firstPartyOrigins']});
    }
    for (const [i, s] of project.schedules.entries()) {
      if (!envs.has(s.environment)) ctx.addIssue({code: 'custom', message: `Unknown environment ${s.environment}`, path: ['schedules', i, 'environment']});
      for (const [j, job] of s.jobs.entries()) if (job.target && !targets.has(job.target)) ctx.addIssue({code: 'custom', message: `Unknown target ${job.target}`, path: ['schedules', i, 'jobs', j, 'target']});
    }
    for (const key of ['featureMap', 'invariants', 'suppressions', 'schedules', 'investigations'] as const) {
      const ids = (project[key] as {id?: string; name?: string}[]).map(x => x.id ?? x.name);
      if (new Set(ids).size !== ids.length) ctx.addIssue({code: 'custom', message: `${key} ids must be unique`, path: [key]});
    }
    const repos = new Set(project.repos.map(r => r.id));
    project.investigations.forEach((recipe, i) => recipe.probes.forEach((probe, j) => {
      if ('repo' in probe && probe.repo && !repos.has(probe.repo))
        ctx.addIssue({code: 'custom', message: 'Probe repository must be declared', path: ['investigations', i, 'probes', j, 'repo']});
    }));
    for (const env of project.environments)
      if (!env.safety.allowedRepairPolicies.includes(project.repairPolicy) && project.repairPolicy !== 'report')
        ctx.addIssue({code: 'custom', message: `Repair policy ${project.repairPolicy} is not permitted in environment ${env.name}`, path: ['repairPolicy']});
  });
export type ProjectV2 = z.infer<typeof projectV2Schema>;

export type ParsedProject = {version: 1; value: z.infer<typeof projectSchema>} | {version: 2; value: ProjectV2};
export function parseProject(body: unknown): ParsedProject {
  if (body && typeof body === 'object' && (body as {schemaVersion?: unknown}).schemaVersion === 2) return {version: 2, value: projectV2Schema.parse(body)};
  return {version: 1, value: projectSchema.parse(body)};
}

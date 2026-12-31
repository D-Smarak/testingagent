export type WebAssertion = {
  probe: {surface: 'web'; location: string; deviceProfile: string; defectClass: string};
  status: 'passed' | 'failed' | 'blocked' | 'skipped';
  signature?: string;
  severity?: 'P0' | 'P1' | 'P2' | 'P3';
  title?: string;
};
export type DetailRoute = {from: string; pattern: string; limit: number; button?: string;
  /** Fixed pages of the target that also fit the pattern (`/shops/risk` for `/shops/:id`); they are not records. */
  except?: string[]};
export type WebSpec = {
  jobId: string; mode: 'matrix' | 'explore'; origin: string; basePath: string; routes: string[]; viewports: string[];
  ignoreHTTPSErrors: boolean; allowedThirdParty: string[]; firstPartyOrigins?: string[]; forbiddenExternalHosts: string[]; outDir: string; maxMinutes: number; settleMs: number;
  /** Those of `routes` that lead to nothing on purpose; "not found" is the right answer there. */
  missingRoutes?: string[];
  /** Record pages to open from a link on the page `from` (see `detailRoutes` in the project schema). */
  detailRoutes?: DetailRoute[];
  login?: {scenario: string; role?: string; perContext?: boolean}; storageStatePath?: string; storageTtlMinutes: number;
  maxParallelViewports?: 1 | 2;
  quality?: {axe: 'off' | 'first-viewport' | 'all'; vitals: boolean; headers: boolean; content?: boolean};
  explorer?: {maxSteps: number; startRoutes: string[]; allowedPathPrefixes: string[]; denyActionPattern: string; model?: string; goal?: string; teamKnowledge?: string; testPhone?: string;
    /** Names and kinds of attached session secrets (prompt-safe). Values arrive only on the child's stdin. */
    secrets?: {name: string; kind: string}[]};
};
export type WebOutcome = {
  assertions: WebAssertion[]; coverage: {surface: 'web'; location: string; deviceProfile: string; contentHash?: string}[];
  files: string[]; notes: string[]; blockedThirdParty: {origin: string; path: string; forbidden: boolean}[];
  fatal?: boolean; explorer?: any;
  /** Per route×viewport Navigation Timing / Core Web Vitals samples and axe rule counts. */
  metrics?: {location: string; viewport: string; lcpMs: number; cls: number; longTasks: number; totalBlockingMs: number; ttfbMs: number | null; loadMs: number | null; a11yViolations?: number}[];
  /** Explicit matrix completion: a viewport counts only when every route was probed in it. */
  matrix?: {requestedViewports: number; requestedProbes: number; completedViewports: string[]; completedProbes: number; truncated: boolean; skipped: {viewport: string; routes: number}[]; peakParallelViewports?: number;
    /** Record pages no link led to, so they were not tested. Never counted as passed. */
    detailsNotReached?: {viewport: string; from: string; pattern: string}[]};
};

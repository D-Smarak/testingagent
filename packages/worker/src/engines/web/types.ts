export type WebAssertion = {
  probe: {surface: 'web'; location: string; deviceProfile: string; defectClass: string};
  status: 'passed' | 'failed' | 'blocked' | 'skipped';
  signature?: string;
  severity?: 'P0' | 'P1' | 'P2' | 'P3';
  title?: string;
};
export type WebSpec = {
  jobId: string; mode: 'matrix' | 'explore'; origin: string; basePath: string; routes: string[]; viewports: string[];
  ignoreHTTPSErrors: boolean; allowedThirdParty: string[]; forbiddenExternalHosts: string[]; outDir: string; maxMinutes: number; settleMs: number;
  login?: {scenario: string}; storageStatePath?: string; storageTtlMinutes: number;
  explorer?: {maxSteps: number; startRoutes: string[]; allowedPathPrefixes: string[]; denyActionPattern: string; model?: string};
};
export type WebOutcome = {
  assertions: WebAssertion[]; coverage: {surface: 'web'; location: string; deviceProfile: string; contentHash?: string}[];
  files: string[]; notes: string[]; blockedThirdParty: {origin: string; path: string; forbidden: boolean}[];
  fatal?: boolean; explorer?: any;
  /** Explicit matrix completion: a viewport counts only when every route was probed in it. */
  matrix?: {requestedViewports: number; requestedProbes: number; completedViewports: string[]; completedProbes: number; truncated: boolean; skipped: {viewport: string; routes: number}[]};
};

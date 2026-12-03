/**
 * W10 X6.3 — realism catalogue types (plan Appendix C).
 *
 * Safety classes:
 * - **A** in-app through the bridge (taps, typing, the in-app lifecycle signal, display overrides): any device.
 * - **B** own package only (relaunch of the app under test, its own permissions).
 * - **C** emulator or simulator only (real Home / app-switch presses, rotation). Never on a physical phone (OD-12).
 * - **D** lane side, on a synthetic lane (network shaping, server errors, session expiry).
 */
import type {DriverActResult, DriverObservation, ExploreDriver, HumanModel} from '../explore-driver.ts';
import type {ExploreStepAction} from '../explore-graph.ts';

export type SafetyClass = 'A' | 'B' | 'C' | 'D';

/** Catalogue groups; realism levels RL3/RL4 count enabled cases per group. */
export type RealismGroup = 'interruption' | 'impatience' | 'input' | 'environment' | 'session' | 'two-device';

export type RealismPlatform = 'android' | 'ios' | 'headless' | 'gym';

export type RealismDevice = {physical: boolean; platform: RealismPlatform; lane: string};

/** What a case needs from the environment beyond `observe` and `act`. */
export type RealismCapability = 'lifecycle' | 'relaunch' | 'navigate' | 'network' | 'display' | 'os' | 'session' | 'permissions' | 'peer' | 'keyboard';

export type NetworkProfile = 'normal' | 'slow' | 'offline';

/** Class D: lane-side shaping between the app and the synthetic backend. */
export interface NetworkShaper {
  setProfile(profile: NetworkProfile, signal?: AbortSignal): Promise<boolean>;
  /** The next `count` requests matching the method (and path shape, if given) fail with `status`. Method
   *  `MUTATING` matches POST, PUT, PATCH and DELETE. */
  failNext(match: {method: string; pathShape?: string}, status: number, count?: number, signal?: AbortSignal): Promise<boolean>;
  /** Invalidate the current session server side (synthetic accounts only). */
  expireSession(signal?: AbortSignal): Promise<boolean>;
  /** Back to normal: no shaping, no pending failures. Always called when a case ends. */
  reset(signal?: AbortSignal): Promise<void>;
}

/** Class A: app-scoped display overrides through the bridge (`ext.testingagent.setDisplayOverrides`). */
export interface DisplayControl {
  setDisplay(opts: {textScale?: number | null; brightness?: 'light' | 'dark' | 'system' | null}, signal?: AbortSignal): Promise<boolean>;
}

/** Class C: OS-level controls of an emulator or simulator. Never handed to a case on a physical phone. */
export interface OsControl {
  pressHome(signal?: AbortSignal): Promise<boolean>;
  appSwitch(signal?: AbortSignal): Promise<boolean>;
  /** Bring the app under test back to the front (own package). */
  bringToFront(signal?: AbortSignal): Promise<boolean>;
  rotate(orientation: 'portrait' | 'landscape', signal?: AbortSignal): Promise<boolean>;
}

/** Sign the synthetic test account out or in again (deterministic set-up, not a UI action). */
export interface SessionControl {
  signOut(signal?: AbortSignal): Promise<boolean>;
  signIn(signal?: AbortSignal): Promise<boolean>;
}

/** Class B: runtime permissions of the app under test only. */
export interface PermissionControl {
  revoke(permission: string, signal?: AbortSignal): Promise<boolean>;
  grant(permission: string, signal?: AbortSignal): Promise<boolean>;
}

/** Key presses the seam's `act` cannot express (backspace for typo corrections). */
export interface KeyboardControl {
  backspace(count: number, signal?: AbortSignal): Promise<boolean>;
}

export type ApiOp = NonNullable<DriverActResult['apiOps']>[number];

/** A driver observation plus optional signals some drivers can add. */
export type RealismObservation = DriverObservation & {
  /** Top edge of the soft keyboard (px), when the driver knows it (bridge `ime` frame). */
  imeTopPx?: number;
  /** Lowest text contrast ratio on screen, when measured. */
  contrastMinRatio?: number;
  /** Share of frames over budget during the last action, when measured. */
  jankFramePct?: number;
};

export type RealismEnv = {
  device: RealismDevice;
  driver: ExploreDriver;
  network?: NetworkShaper;
  display?: DisplayControl;
  os?: OsControl;
  session?: SessionControl;
  permissions?: PermissionControl;
  keyboard?: KeyboardControl;
  /** Second device signed in as the same account (case 26). */
  peer?: ExploreDriver;
  /** Pointer and timing model; default is the fixed (RL1) model. */
  human?: HumanModel;
  /** Drains API operations seen since the last call (network tap), for effects outside `act` results. */
  drainApiOps?: () => ApiOp[];
  /** Injected for tests and the gym's simulated clock; default is a real timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /** Synthetic inputs (lane test accounts, deep links). Never logged. */
  inputs?: {signIn?: {identifier: string; secret: string}; deepLink?: {url: string; route: string}; permission?: string};
};

/** Script steps. Controls are addressed by `controlKey`, resolved against the latest observation at run time. */
export type RealismStep =
  | {op: 'tap'; key: string; repeat?: number; intervalMs?: number; immediate?: boolean; tag?: string}
  | {op: 'type'; key: string; text: string; secret?: boolean; immediate?: boolean; tag?: string}
  /** Per-key typing from the human model, with backspace corrections (needs `keyboard`). */
  | {op: 'type-plan'; key: string; text: string; tag?: string}
  | {op: 'act'; step: ExploreStepAction; immediate?: boolean; tag?: string}
  /** Abstract: compiled to the in-app lifecycle signal (phones) or a real Home press (emulators, simulators). */
  | {op: 'background'; holdMs: number}
  /** Abstract: a short interruption (inactive, then active again). */
  | {op: 'interrupt'; holdMs: number}
  | {op: 'lifecycle'; event: 'pause' | 'resume' | 'inactive'}
  | {op: 'os'; call: 'home' | 'app-switch' | 'front' | 'rotate'; orientation?: 'portrait' | 'landscape'}
  | {op: 'relaunch'}
  | {op: 'navigate'; route: string}
  | {op: 'wait'; ms: number}
  | {op: 'observe'; tag: string}
  /** Marks a phase: API operations from here to the next phase marker are also kept under `apiOpsAfter[name]`. */
  | {op: 'phase'; name: string}
  /** Backspace presses (needs `keyboard`). */
  | {op: 'backspace'; count: number}
  | {op: 'network'; profile: NetworkProfile}
  | {op: 'fail-next'; method: string; pathShape?: string; status: number; count?: number}
  | {op: 'expire-session'}
  | {op: 'display'; textScale?: number | null; brightness?: 'light' | 'dark' | 'system' | null}
  | {op: 'session'; call: 'sign-out' | 'sign-in'}
  | {op: 'permission'; call: 'revoke' | 'grant'; permission: string}
  | {op: 'peer'; call: 'relaunch' | 'observe'; tag?: string};

export type RealismActRecord = {op: RealismStep['op']; key?: string; tag?: string; result: DriverActResult};

export type RealismEvidence = {
  before: RealismObservation;
  after: RealismObservation;
  tagged: Record<string, RealismObservation>;
  acts: RealismActRecord[];
  /** Every API operation seen during the case, in order. */
  apiOps: ApiOp[];
  /** Operations seen in each phase, from its `phase` marker to the next one (e.g. after resume). */
  apiOpsAfter: Record<string, ApiOp[]>;
  /** What the case typed, by control key, plus `@`-prefixed context (e.g. `@deepLinkRoute`). Synthetic values;
   *  checkers compare them and never return them. */
  intended: Record<string, string>;
};

/** `ok: null` means the invariant could not be decided from what the driver observes. Details never carry values. */
export type InvariantResult = {ok: boolean | null; details: string[]};

export type RealismCaseStatus = 'implemented' | 'partial' | 'blocked';

export type RealismCase = {
  /** `RC01` … `RC28`, matching Appendix C's numbers. */
  id: string;
  n: number;
  name: string;
  /** Safety classes from Appendix C (case 4 is "A, C"). */
  classes: readonly SafetyClass[];
  /** Classes this implementation actually uses. */
  usesClasses: readonly SafetyClass[];
  group: RealismGroup;
  mustStayTrue: string;
  requires: readonly RealismCapability[];
  status: RealismCaseStatus;
  /** For `partial` and `blocked`: what is missing. */
  blockedBy?: string;
  /** Platforms the case cannot run on, with the reason. */
  refusedOn?: Partial<Record<RealismPlatform, string>>;
  /** Precondition on the screen the case starts from. */
  applies(before: RealismObservation, env: Pick<RealismEnv, 'inputs'>): boolean;
  /** The steps to inject (abstract `background`/`interrupt` steps are compiled per device by the gate). */
  script(before: RealismObservation, env: Pick<RealismEnv, 'inputs'>): RealismStep[];
  /** Pure invariant ("must stay true") over the evidence. */
  check(evidence: RealismEvidence): InvariantResult;
};

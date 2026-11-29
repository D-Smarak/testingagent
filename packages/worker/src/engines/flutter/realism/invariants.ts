/**
 * W10 X6.3 — pure helpers for realism invariants and target selection. No I/O; nothing here returns a typed value.
 */
import type {ExploreAction} from '../explore-graph.ts';
import type {ApiOp, InvariantResult, RealismObservation} from './types.ts';

export const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
export const isMutation = (op: ApiOp): boolean => MUTATING_METHODS.has(op.method.toUpperCase());
export const isSuccess = (op: ApiOp): boolean => op.status >= 200 && op.status < 300;
export const opShape = (op: ApiOp): string => `${op.method.toUpperCase()} ${op.pathShape}`;

/** Successful mutations per method + path shape. */
export function mutationCounts(ops: readonly ApiOp[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const op of ops) if (isMutation(op) && isSuccess(op)) m.set(opShape(op), (m.get(opShape(op)) ?? 0) + 1);
  return m;
}

/** Shapes that changed the backend more than once. */
export function duplicateMutations(ops: readonly ApiOp[]): string[] {
  return [...mutationCounts(ops)].filter(([, n]) => n > 1).map(([k]) => k);
}

const SIGN_IN_ROUTE = /(^|\/)(log-?in|sign-?in|auth|welcome|onboard(ing)?|otp|verify)(\/|$|\?)/i;
export const isSignInRoute = (route: string | null | undefined): boolean => !!route && SIGN_IN_ROUTE.test(route);

/** A human-readable problem message (validation or error) — what "a clear message" means here. */
const MESSAGE = /(invalid|required|incorrect|must|please|try again|failed|could not|couldn'?t|unable|not (valid|allowed|found)|too (long|short|many)|error|offline|no (internet|connection)|expired|sign in again|log in again|session)/i;
export const messageLabels = (obs: RealismObservation): string[] => obs.labels.filter((l) => MESSAGE.test(l));

/** Technical text a user should never see. */
const TECHNICAL = /(Exception|StackTrace|stack trace|\bat [A-Za-z_]+\.dart|\.dart:\d+|TypeError|NoSuchMethod|RangeError|FormatException|SocketException|HttpException|DioException|\bnull\b|\bundefined\b|NaN|\{\{|\}\}|_[a-z]+_[a-z]+_key\b)/;
export function technicalText(obs: RealismObservation): number {
  return (obs.uiHealth?.rawErrorText?.length ?? 0) + obs.labels.filter((l) => TECHNICAL.test(l)).length;
}

/** Foreground, no Flutter error screen, no technical text. */
export function healthProblems(obs: RealismObservation, label = 'after'): string[] {
  const out: string[] = [];
  if (!obs.foreground) out.push(`${label}: app not in the foreground`);
  if (obs.uiHealth?.errorScreen) out.push(`${label}: error screen`);
  const tech = technicalText(obs);
  if (tech) out.push(`${label}: ${tech} technical text label(s)`);
  return out;
}

export const spinners = (obs: RealismObservation): number => obs.uiHealth?.spinners ?? 0;
export const clipped = (obs: RealismObservation): number => obs.uiHealth?.clippedText ?? 0;

export function findAction(obs: RealismObservation, key: string): ExploreAction | undefined {
  return obs.actions.find((a) => a.controlKey === key);
}

export function labelJaccard(a: readonly string[], b: readonly string[]): number {
  const A = new Set(a), B = new Set(b);
  if (!A.size && !B.size) return 1;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/** `route` is `base` or a screen below it. */
export const routeAtOrBelow = (route: string | null, base: string | null): boolean =>
  route !== null && base !== null && (route === base || route.startsWith(base.endsWith('/') ? base : base + '/'));

/** Problems fail; otherwise anything undecided makes the result inconclusive; notes ride along on a pass. */
export const verdict = (problems: string[], undecided: string[] = [], notes: string[] = []): InvariantResult =>
  problems.length ? {ok: false, details: problems} : undecided.length ? {ok: null, details: [...undecided, ...notes]} : {ok: true, details: notes};

// ---------------------------------------------------------------------------------------------------------------
// Target selection (on the observation a case starts from)
// ---------------------------------------------------------------------------------------------------------------

const SUBMIT = /\b(submit|save|send|post|continue|next|sign ?in|log ?in|sign ?up|register|confirm|done|create|add|buy|order|pay|update|apply|search|go)\b/i;
const BACK = /^(back|close|cancel|navigate up|go back)$|\bback\b/i;
const text = (a: ExploreAction) => `${a.label} ${a.identifier} ${a.hint}`.trim();

export const pick = {
  fields: (obs: RealismObservation) => obs.actions.filter((a) => a.kind === 'textField' && a.enabled),
  field: (obs: RealismObservation, i = 0) => pick.fields(obs)[i],
  plainField: (obs: RealismObservation) => pick.fields(obs).find((a) => !a.obscured),
  secretField: (obs: RealismObservation) => pick.fields(obs).find((a) => a.obscured),
  buttons: (obs: RealismObservation) => obs.actions.filter((a) => a.kind !== 'textField' && a.enabled && !BACK.test(text(a))),
  submit: (obs: RealismObservation) => {
    const buttons = pick.buttons(obs).filter((a) => a.kind === 'button' || a.kind === 'tap');
    return buttons.find((a) => SUBMIT.test(text(a))) ?? (pick.fields(obs).length ? buttons.at(-1) : undefined);
  },
  backControl: (obs: RealismObservation) => obs.actions.find((a) => a.enabled && a.kind !== 'textField' && BACK.test(text(a))),
  /** A tappable control that is not a field, submit or back (navigation candidates). */
  navTarget: (obs: RealismObservation, i = 0) => pick.buttons(obs).filter((a) => !SUBMIT.test(text(a)))[i],
};

/** Synthetic edge inputs for case 14 (no real data): long text, emoji, Devanagari, Nepali numerals. */
export const EDGE_INPUTS: readonly {name: string; text: string}[] = Object.freeze([
  {name: 'long', text: 'Lorem ipsum dolor sit amet '.repeat(12).trim()},
  {name: 'emoji', text: 'Namaste 🙏🏽 test ✨👍🏼🇳🇵'},
  {name: 'devanagari', text: 'नमस्ते परीक्षण संदेश'},
  {name: 'nepali-numerals', text: '१२३४५६७८९०'},
]);

/** The field took the text: exactly, or a prefix of it (a maxLength cut). */
export function accepted(value: string | undefined, input: string): boolean {
  if (value === undefined) return false;
  return value === input || (value.length > 0 && input.startsWith(value));
}

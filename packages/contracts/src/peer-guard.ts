/**
 * D-42 item 7 — two TestingAgent test accounts may message and call each other on `staging-live`, and nobody else.
 *
 * A two-user prompt run starts one `mobile-explore` job per account; each job is told its peer (the other test
 * account's role and username). This module is the pure verdict the Android driver applies before every tap and every
 * text entry of such a job:
 *  - a contact action (call, video call, message, send, chat) runs only when the target names the peer, or when the
 *    screen shows the peer's username and no other account handle; otherwise it is refused (fail closed);
 *  - a search field is filled with the peer's username (so the explorer finds the peer, not a stranger);
 *  - a composer field (refused on the staging lane for everyone else) accepts one synthetic `TA-…` line, and only on a
 *    screen that shows the peer alone.
 * Every other staging rule (sign-in data fields, phone fields, unlabeled controls, IME submit, deny pattern) is unchanged.
 */
import {realControlTexts, stagingTextEntryRefusal} from './staging-lane.ts';

/** Usernames of the W11 staging test accounts are `ta_w11_<role>` (docs/fleet handoff 2026-12-04; oracles client). */
export const STAGING_TEST_USERNAME_PREFIX = 'ta_w11_';
export const TEST_ACCOUNT_USERNAME = /^ta_w11_[a-z][a-z0-9]{0,19}$/;
const ROLE = /^[a-z][a-z0-9]{0,19}$/;

/** The username of a staging test-account role (`user2` -> `ta_w11_user2`), or undefined for a role outside the convention. */
export function testAccountUsername(role: string): string | undefined {
  return ROLE.test(role) ? STAGING_TEST_USERNAME_PREFIX + role : undefined;
}

export type PeerContext = {role: string; username: string; /** The signed-in account's own username (its handle on screen is not "another person"). */ self?: string; /** Short tag for synthetic message text. */ tag?: string};

/** Controls that start a conversation or a call. */
export const CONTACT_ACTION_LABEL = /\b(?:(?:video|voice|audio)\s*call|call(?:ing)?|dial|ring|send(?:\s+(?:a\s+)?message)?|message|chat|dm)\b/i;
/** Controls that place a call (refused on staging outside a two-user run: a call would ring a real person). */
export const CALL_ACTION_LABEL = /\b(?:(?:video|voice|audio)\s*call|call|dial)\b/i;
const HANDLE = /@([A-Za-z0-9_.]{3,30})/g;
const PEOPLE_SEARCH_FIELD = /\bsearch\b|\bfind\b|people|user ?name/i;

/** Top-level alternatives of a regex source (`a|b(c|d)|e` -> `a`, `b(c|d)`, `e`); escapes and groups respected. */
export function topLevelAlternatives(source: string): string[] {
  const out: string[] = [];
  let depth = 0, cls = false, cur = '';
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === '\\') { cur += c + (source[i + 1] ?? ''); i++; continue; }
    if (cls) { if (c === ']') cls = false; cur += c; continue; }
    if (c === '[') cls = true;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === '|' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

/** Deny-pattern words a peer run hands to the peer gate instead (the gate allows them only towards the peer). */
const PEER_GATED_WORDS = new Set(['call', 'send', 'message', 'chat']);

/**
 * The target's deny pattern for a peer run: the bare contact words (`call`, `send`, `message`, `chat`, also as `\bcall\b`)
 * are removed, so those controls reach `peerStepDecision`, which allows them only towards the peer. Every other word
 * (gift, pay, follow, block, report, share, go live …) stays denied. Unparseable results fall back to the original.
 */
export function peerDenyPattern(pattern: string): string {
  const kept = topLevelAlternatives(pattern).filter(a => !PEER_GATED_WORDS.has(a.replace(/\\b/g, '').trim().toLowerCase()));
  const next = kept.join('|');
  try { new RegExp(next, 'i'); return next || pattern; } catch { return pattern; }
}

/** Does the screen show the peer, and which other `@handles` does it show? */
export function peerOnScreen(labels: readonly string[], peer: Pick<PeerContext, 'username' | 'self'>): {visible: boolean; others: string[]} {
  const want = peer.username.toLowerCase();
  const self = peer.self?.toLowerCase();
  let visible = false;
  const others = new Set<string>();
  for (const raw of labels) {
    const text = String(raw ?? '');
    const lower = text.toLowerCase();
    if (lower.includes(want)) visible = true;
    for (const m of text.matchAll(HANDLE)) {
      const h = m[1]!.toLowerCase().replace(/\.+$/, '');
      if (h !== want && h !== self) others.add(h);
    }
  }
  return {visible, others: [...others].sort()};
}

export type PeerVerdict =
  | {verdict: 'pass'}
  | {verdict: 'refuse'; reason: string}
  | {verdict: 'rewrite'; text: string}
  | {verdict: 'allow-composer'; text: string};

/** The synthetic message a peer run types (scenario rule: typed text starts with `TA-`). */
export const peerMessageText = (peer: Pick<PeerContext, 'tag'>) => `TA-${(peer.tag ?? 'peer').replace(/[^A-Za-z0-9-]/g, '').slice(0, 12) || 'peer'} hello from TestingAgent`;

/**
 * Verdict for one tap-like or text step of a peer run. `targetTexts` are the control's label, hint, identifier (and the
 * step label); `screenLabels` are the labels of the current screen.
 */
export function peerStepDecision(peer: PeerContext, step: {kind: string; targetTexts: readonly (string | undefined | null)[]; screenLabels: readonly string[]}): PeerVerdict {
  const texts = realControlTexts(step.targetTexts);
  const screen = peerOnScreen(step.screenLabels, peer);
  const alone = screen.visible && !screen.others.length;
  if (step.kind === 'tap' || step.kind === 'long-press') {
    if (!texts.some(t => CONTACT_ACTION_LABEL.test(t))) return {verdict: 'pass'};
    if (texts.some(t => t.toLowerCase().includes(peer.username.toLowerCase()))) return {verdict: 'pass'};
    if (alone) return {verdict: 'pass'};
    return {verdict: 'refuse', reason: screen.visible
      ? `Contact action skipped: the screen also shows other accounts (${screen.others.slice(0, 3).join(', ')}); a two-user run messages and calls only @${peer.username}`
      : `Contact action skipped: the screen does not show the peer test account @${peer.username}; a two-user run messages and calls nobody else`};
  }
  if (step.kind === 'type') {
    const refusal = stagingTextEntryRefusal(texts);
    if (refusal && /composer field/.test(refusal)) {
      if (alone) return {verdict: 'allow-composer', text: peerMessageText(peer)};
      return {verdict: 'refuse', reason: `Message text skipped: only a conversation that shows the peer test account @${peer.username} alone may receive one`};
    }
    if (!refusal && texts.some(t => PEOPLE_SEARCH_FIELD.test(t))) return {verdict: 'rewrite', text: peer.username};
    return {verdict: 'pass'};
  }
  return {verdict: 'pass'};
}

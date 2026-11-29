/**
 * W10 X6.3 — the realism catalogue (plan Appendix C) as data plus executable definitions.
 *
 * Each case: Appendix C's number, name, safety class and "must stay true"; the steps it injects (seam calls:
 * `act`, `lifecycle`, `relaunch`, `navigate`, plus the `NetworkShaper` for class D); and a pure invariant over the
 * evidence. Abstract `background` / `interrupt` steps are compiled per device by `gate.ts`: the in-app lifecycle
 * signal on physical phones (OD-12 safe default), a real Home / app-switch press only on emulators and simulators.
 *
 * Inputs typed by cases are synthetic constants (or the lane's synthetic account from `env.inputs`); checkers compare
 * values and report only booleans and counts.
 */
import type {ExploreAction} from '../explore-graph.ts';
import {
  accepted, clipped, duplicateMutations, EDGE_INPUTS, findAction, healthProblems, isMutation, isSignInRoute, isSuccess, labelJaccard,
  messageLabels, mutationCounts, opShape, pick, routeAtOrBelow, spinners, technicalText, verdict,
} from './invariants.ts';
import type {RealismCase, RealismEvidence, RealismObservation, RealismStep} from './types.ts';

const SETTLE = 800;
const LONG_SETTLE = 2500;
/** Long idle (case 28). Real devices wait this long; the gym's clock is simulated. */
export const LONG_IDLE_MS = 120_000;

const field = (ev: RealismEvidence, obs: RealismObservation, key: string): {problems: string[]; undecided: string[]} => {
  const a = findAction(obs, key);
  if (!a) return {problems: ['typed field missing'], undecided: []};
  if (a.obscured) return {problems: [], undecided: ['obscured field: value not observable']};
  if (a.value === undefined) return {problems: [], undecided: ['driver does not report field values']};
  return a.value === ev.intended[key] ? {problems: [], undecided: []} : {problems: ['typed value changed'], undecided: []};
};

const keyOf = (a: ExploreAction | undefined) => a?.controlKey ?? '';
/** Field contents of a form, as one comparable string (compared, never reported). */
const formState = (obs: RealismObservation | undefined) => (obs ? pick.fields(obs).map((f) => `${f.controlKey}=${f.value ?? '?'}`).join('\u0001') : '');
const set = (xs: string[]) => [...new Set(xs)].sort().join('\u0001');

function def(c: Omit<RealismCase, 'id' | 'usesClasses' | 'status'> & Partial<Pick<RealismCase, 'usesClasses' | 'status'>>): RealismCase {
  return Object.freeze({
    ...c,
    id: `RC${String(c.n).padStart(2, '0')}`,
    usesClasses: Object.freeze([...(c.usesClasses ?? c.classes)]),
    classes: Object.freeze([...c.classes]),
    requires: Object.freeze([...c.requires]),
    status: c.status ?? 'implemented',
  });
}

export const REALISM_CASES: readonly RealismCase[] = Object.freeze([
  def({
    n: 1, name: 'Background and resume in the middle of a form', classes: ['A'], group: 'interruption', mustStayTrue: 'Typed values remain', requires: ['lifecycle'],
    applies: (b) => !!pick.plainField(b),
    script: (b) => [{op: 'type', key: keyOf(pick.plainField(b)), text: 'ta realism one'}, {op: 'background', holdMs: 3000}, {op: 'wait', ms: SETTLE}],
    check: (ev) => {
      const key = Object.keys(ev.intended).find((k) => !k.startsWith('@')) ?? '';
      const f = field(ev, ev.after, key);
      return verdict([...healthProblems(ev.after), ...f.problems], f.undecided);
    },
  }),
  def({
    n: 2, name: 'Background while a request is pending', classes: ['A'], group: 'interruption', mustStayTrue: 'One result, no duplicate, no stuck spinner', requires: ['lifecycle'],
    applies: (b) => !!pick.submit(b),
    script: (b) => [{op: 'tap', key: keyOf(pick.submit(b)), immediate: true}, {op: 'background', holdMs: 2000}, {op: 'wait', ms: LONG_SETTLE}],
    check: (ev) => verdict([
      ...healthProblems(ev.after),
      ...duplicateMutations(ev.apiOps).map((s) => `duplicate change: ${s}`),
      ...(spinners(ev.after) > 0 ? [`stuck spinner (${spinners(ev.after)})`] : []),
    ]),
  }),
  def({
    n: 3, name: 'Kill and relaunch the app', classes: ['B'], group: 'session', mustStayTrue: 'Session kept; no crash on start', requires: ['relaunch'],
    applies: (b) => !isSignInRoute(b.route),
    script: () => [{op: 'relaunch'}, {op: 'wait', ms: LONG_SETTLE}],
    check: (ev) => verdict([
      ...healthProblems(ev.after),
      ...(ev.acts.some((a) => a.op === 'relaunch' && !a.result.performed) ? ['relaunch failed'] : []),
      ...(isSignInRoute(ev.after.route) ? ['session lost: sign-in screen after relaunch'] : []),
    ]),
  }),
  def({
    n: 4, name: 'Rotate or resize mid-flow', classes: ['A', 'C'], usesClasses: ['C'], group: 'environment', mustStayTrue: 'No overflow; state kept', requires: ['os'],
    status: 'partial',
    blockedBy: 'Class C part (emulator/simulator rotation through OsControl) is implemented. The class A part (in-app resize on a phone) needs a viewport-size override in the bridge, which `setDisplayOverrides` does not have.',
    applies: () => true,
    script: () => [{op: 'os', call: 'rotate', orientation: 'landscape'}, {op: 'wait', ms: SETTLE}, {op: 'observe', tag: 'landscape'}, {op: 'os', call: 'rotate', orientation: 'portrait'}, {op: 'wait', ms: SETTLE}],
    check: (ev) => {
      const land = ev.tagged.landscape;
      const problems = [...healthProblems(ev.after)];
      if (!land) return verdict(problems, ['no landscape observation']);
      problems.push(...healthProblems(land, 'landscape'));
      if (clipped(land) > clipped(ev.before)) problems.push(`overflow in landscape: ${clipped(land) - clipped(ev.before)} more clipped text`);
      if (ev.after.stateId !== ev.before.stateId && labelJaccard(ev.before.labels, ev.after.labels) < 0.8) problems.push('state not kept after rotating back');
      return verdict(problems);
    },
  }),
  def({
    n: 5, name: 'Keyboard opens over the focused field', classes: ['A'], group: 'input', mustStayTrue: 'The field stays visible', requires: [],
    applies: (b) => !!pick.field(b),
    script: (b) => [{op: 'tap', key: keyOf(pick.field(b))}, {op: 'wait', ms: 600}, {op: 'observe', tag: 'focused'}],
    check: (ev) => {
      const obs = ev.tagged.focused;
      const key = ev.acts.find((a) => a.op === 'tap')?.key ?? '';
      if (!obs) return verdict([], ['no focused observation']);
      if (obs.keyboardShown === undefined) return verdict([], ['driver does not report the keyboard']);
      if (!obs.keyboardShown) return verdict([], ['keyboard not shown']);
      const f = findAction(obs, key);
      if (!f) return verdict(['focused field no longer on screen']);
      const notes: string[] = [];
      let imeTop = obs.imeTopPx;
      if (imeTop === undefined) { imeTop = obs.screen.height * 0.58; notes.push('keyboard top estimated at 58% of the screen'); }
      return verdict([...(f.box.bottom > imeTop || f.box.top < 0 ? ['focused field hidden by the keyboard'] : [])], [], notes);
    },
  }),
  def({
    n: 6, name: 'Short interruption, inactive then active', classes: ['A'], group: 'interruption', mustStayTrue: 'Timers and media recover', requires: ['lifecycle'],
    applies: () => true,
    script: () => [{op: 'interrupt', holdMs: 1500}, {op: 'wait', ms: LONG_SETTLE}],
    check: (ev) => verdict([
      ...healthProblems(ev.after),
      ...(ev.after.route !== ev.before.route ? ['screen changed after a short interruption'] : []),
      ...(spinners(ev.after) > 0 ? [`spinner did not recover (${spinners(ev.after)})`] : []),
    ], [], ['media playback is not observable through the seam; timers are checked through spinners and route']),
  }),
  def({
    n: 7, name: 'Double tap on a submit button', classes: ['A'], group: 'impatience', mustStayTrue: 'Exactly one backend change', requires: [],
    applies: (b) => !!pick.submit(b),
    script: (b) => [{op: 'tap', key: keyOf(pick.submit(b)), repeat: 2, intervalMs: 90, immediate: true}, {op: 'wait', ms: LONG_SETTLE}],
    check: (ev) => verdict([...healthProblems(ev.after), ...duplicateMutations(ev.apiOps).map((s) => `duplicate change: ${s}`)]),
  }),
  def({
    n: 8, name: 'Rage taps on a slow control', classes: ['A'], group: 'impatience', mustStayTrue: 'No crash, no duplicate', requires: [],
    applies: (b) => !!(pick.submit(b) ?? pick.navTarget(b)),
    script: (b) => [{op: 'tap', key: keyOf(pick.submit(b) ?? pick.navTarget(b)), repeat: 5, intervalMs: 120, immediate: true}, {op: 'wait', ms: LONG_SETTLE}],
    check: (ev) => verdict([
      ...healthProblems(ev.after),
      ...(ev.acts.some((a) => a.result.leftApp) ? ['app left the foreground during rage taps'] : []),
      ...duplicateMutations(ev.apiOps).map((s) => `duplicate change: ${s}`),
    ]),
  }),
  def({
    n: 9, name: 'Back while loading', classes: ['A'], group: 'impatience', mustStayTrue: 'No orphan spinner or late error', requires: [],
    applies: (b) => !!(pick.navTarget(b) ?? pick.submit(b)),
    script: (b) => [{op: 'tap', key: keyOf(pick.navTarget(b) ?? pick.submit(b)), immediate: true}, {op: 'act', step: {kind: 'back'}, immediate: true}, {op: 'wait', ms: LONG_SETTLE}],
    check: (ev) => verdict([
      ...healthProblems(ev.after),
      ...(spinners(ev.after) > 0 ? [`orphan spinner (${spinners(ev.after)})`] : []),
      ...(messageLabels(ev.after).length > messageLabels(ev.before).length ? ['late error message after going back'] : []),
    ]),
  }),
  def({
    n: 10, name: 'Tap during a page transition', classes: ['A'], group: 'impatience', mustStayTrue: 'Lands on the intended screen', requires: [],
    applies: (b) => !!pick.navTarget(b, 0) && !!pick.navTarget(b, 1),
    script: (b) => [
      {op: 'tap', key: keyOf(pick.navTarget(b, 0))}, {op: 'wait', ms: SETTLE}, {op: 'observe', tag: 'intended'},
      {op: 'act', step: {kind: 'back'}}, {op: 'wait', ms: SETTLE},
      {op: 'tap', key: keyOf(pick.navTarget(b, 0)), immediate: true}, {op: 'tap', key: keyOf(pick.navTarget(b, 1)), immediate: true}, {op: 'wait', ms: LONG_SETTLE},
    ],
    check: (ev) => {
      const intended = ev.tagged.intended;
      if (!intended || intended.route === ev.before.route) return verdict(healthProblems(ev.after), ['the first control does not navigate']);
      return verdict([...healthProblems(ev.after), ...(routeAtOrBelow(ev.after.route, intended.route) ? [] : ['tap during the transition landed on another screen'])]);
    },
  }),
  def({
    n: 11, name: 'Fast fling to the end and back', classes: ['A'], group: 'input', mustStayTrue: 'The list stays consistent; frame budget kept', requires: [],
    applies: (b) => b.actions.length >= 3,
    script: () => [
      ...Array.from({length: 6}, (): RealismStep => ({op: 'act', step: {kind: 'scroll', direction: 'DOWN'}, immediate: true})),
      ...Array.from({length: 8}, (): RealismStep => ({op: 'act', step: {kind: 'scroll', direction: 'UP'}, immediate: true})),
      {op: 'wait', ms: SETTLE},
    ],
    check: (ev) => {
      const problems = [...healthProblems(ev.after)];
      if (labelJaccard(ev.before.labels, ev.after.labels) < 0.7) problems.push('list not consistent after flinging back to the top');
      const jank = ev.after.jankFramePct;
      if (jank !== undefined && jank > 20) problems.push(`frame budget missed on ${Math.round(jank)}% of frames`);
      return verdict(problems, [], jank === undefined ? ['frame budget not measured by this driver'] : []);
    },
  }),
  def({
    n: 12, name: 'Leave a flow half way and return', classes: ['A'], group: 'interruption', mustStayTrue: 'Draft or cart is kept or clearly reset', requires: ['navigate'],
    applies: (b) => !!pick.plainField(b) && !!b.route,
    script: (b) => [
      {op: 'type', key: keyOf(pick.plainField(b)), text: 'ta draft twelve'}, {op: 'act', step: {kind: 'back'}}, {op: 'wait', ms: SETTLE}, {op: 'observe', tag: 'left'},
      {op: 'navigate', route: b.route!}, {op: 'wait', ms: SETTLE},
    ],
    check: (ev) => {
      if (!ev.tagged.left || ev.tagged.left.route === ev.before.route) return verdict(healthProblems(ev.after), ['back did not leave the flow']);
      if (ev.after.route !== ev.before.route) return verdict(healthProblems(ev.after), ['could not return to the flow']);
      const key = Object.keys(ev.intended).find((k) => !k.startsWith('@')) ?? '';
      const a = findAction(ev.after, key);
      const original = findAction(ev.before, key)?.value ?? '';
      if (!a) return verdict([...healthProblems(ev.after), 'draft field missing after return']);
      if (a.value === undefined) return verdict(healthProblems(ev.after), ['driver does not report field values']);
      const ok = a.value === ev.intended[key] || a.value === '' || a.value === original;
      return verdict([...healthProblems(ev.after), ...(ok ? [] : ['draft partly kept: neither kept nor reset'])]);
    },
  }),
  def({
    n: 13, name: 'Typos with corrections', classes: ['A'], group: 'input', mustStayTrue: 'Validation matches the final text', requires: ['keyboard'],
    applies: (b) => !!pick.plainField(b),
    script: (b) => {
      const key = keyOf(pick.plainField(b));
      const text = 'tarealism thirteen';
      return [
        {op: 'type-plan', key, text}, {op: 'wait', ms: SETTLE}, {op: 'observe', tag: 'typed'},
        {op: 'backspace', count: [...text].length}, {op: 'type', key, text}, {op: 'wait', ms: SETTLE}, {op: 'observe', tag: 'direct'},
      ];
    },
    check: (ev) => {
      const typed = ev.tagged.typed, direct = ev.tagged.direct;
      if (!typed || !direct) return verdict([], ['missing observations']);
      const key = Object.keys(ev.intended).find((k) => !k.startsWith('@')) ?? '';
      const f = field(ev, typed, key);
      const problems = [...healthProblems(direct), ...f.problems.map((p) => `after corrections: ${p}`)];
      if (set(messageLabels(typed)) !== set(messageLabels(direct))) problems.push('validation after corrections differs from validation of the same final text');
      return verdict(problems, f.undecided);
    },
  }),
  def({
    n: 14, name: 'Paste long text, emoji, Devanagari, Nepali numerals', classes: ['A'], group: 'input', mustStayTrue: 'No overflow; accepted or clearly refused', requires: ['navigate'],
    applies: (b) => !!pick.plainField(b) && !!b.route,
    script: (b) => EDGE_INPUTS.flatMap((input, i): RealismStep[] => [
      ...(i > 0 ? [{op: 'navigate', route: b.route!} as RealismStep, {op: 'wait', ms: SETTLE} as RealismStep] : []),
      {op: 'type', key: keyOf(pick.plainField(b)), text: input.text, tag: `edge:${input.name}`}, {op: 'wait', ms: SETTLE}, {op: 'observe', tag: `edge:${input.name}`},
    ]),
    check: (ev) => {
      const problems: string[] = [], undecided: string[] = [];
      const key = ev.acts.find((a) => a.op === 'type')?.key ?? '';
      for (const input of EDGE_INPUTS) {
        const obs = ev.tagged[`edge:${input.name}`];
        if (!obs) { undecided.push(`${input.name}: not observed`); continue; }
        problems.push(...healthProblems(obs, input.name));
        if (clipped(obs) > clipped(ev.before)) problems.push(`${input.name}: overflow (${clipped(obs) - clipped(ev.before)} more clipped text)`);
        const value = findAction(obs, key)?.value;
        if (value === undefined) { undecided.push(`${input.name}: value not observable`); continue; }
        const refused = messageLabels(obs).length > messageLabels(ev.before).length;
        const old = ev.intended[`@before:edge:${input.name}`] ?? '';
        const entered = value.startsWith(old) ? value.slice(old.length) : undefined;
        if (!accepted(entered, input.text) && !refused) problems.push(`${input.name}: silently changed or dropped`);
      }
      return verdict(problems, undecided);
    },
  }),
  def({
    n: 15, name: 'Leading and trailing spaces in sign-in fields', classes: ['A'], group: 'input', mustStayTrue: 'Trimmed, or a clear message', requires: [],
    applies: (b, env) => isSignInRoute(b.route) && !!pick.plainField(b) && !!pick.submit(b) && !!env.inputs?.signIn,
    script: (b, env) => {
      const s = env.inputs!.signIn!;
      const secret = pick.secretField(b);
      return [
        {op: 'type', key: keyOf(pick.plainField(b)), text: `  ${s.identifier}  `, secret: true},
        ...(secret ? [{op: 'type', key: keyOf(secret), text: s.secret, secret: true} as RealismStep] : []),
        {op: 'tap', key: keyOf(pick.submit(b))}, {op: 'wait', ms: LONG_SETTLE},
      ];
    },
    check: (ev) => {
      const signedIn = !isSignInRoute(ev.after.route);
      const message = messageLabels(ev.after).length > 0;
      return verdict([...healthProblems(ev.after), ...(signedIn || message ? [] : ['spaces neither trimmed nor explained'])]);
    },
  }),
  def({
    n: 16, name: 'Instant fill and immediate submit', classes: ['A'], group: 'impatience', mustStayTrue: 'Validators still run', requires: ['navigate'],
    applies: (b) => pick.fields(b).length > 0 && !!pick.submit(b) && !!b.route,
    script: (b) => {
      const fill = (immediate: boolean): RealismStep[] => pick.fields(b).filter((f) => !f.obscured)
        .map((f) => ({op: 'type', key: f.controlKey, text: 'x', tag: `${immediate ? 'instant' : 'careful'}:${f.controlKey}`}) as RealismStep);
      return [
        {op: 'phase', name: 'careful'}, ...fill(false), {op: 'wait', ms: SETTLE}, {op: 'tap', key: keyOf(pick.submit(b))}, {op: 'wait', ms: LONG_SETTLE}, {op: 'observe', tag: 'careful'},
        {op: 'navigate', route: b.route!}, {op: 'wait', ms: SETTLE},
        {op: 'phase', name: 'instant'}, ...fill(true).map((s) => ({...s, immediate: true}) as RealismStep), {op: 'tap', key: keyOf(pick.submit(b)), immediate: true}, {op: 'wait', ms: LONG_SETTLE},
      ];
    },
    check: (ev) => {
      const careful = ev.tagged.careful;
      if (!careful) return verdict([], ['no careful observation']);
      // Both phases must start from the same field contents, or their outcomes are not comparable.
      const keys = Object.keys(ev.intended).filter((k) => k.startsWith('@before:careful:')).map((k) => k.slice('@before:careful:'.length));
      if (keys.some((k) => ev.intended[`@before:instant:${k}`] !== ev.intended[`@before:careful:${k}`])) {
        return verdict(healthProblems(ev.after), ['the form kept its contents after returning: phases not comparable']);
      }
      const carefulOps = ev.apiOpsAfter.careful ?? [];
      const instantOps = ev.apiOpsAfter.instant ?? [];
      const problems = [...healthProblems(ev.after)];
      const carefulMsg = messageLabels(careful).length > 0, instantMsg = messageLabels(ev.after).length > 0;
      if (carefulMsg && !instantMsg) problems.push('validation message missing when filled and submitted instantly');
      const carefulChanges = [...mutationCounts(carefulOps).keys()].length, instantChanges = [...mutationCounts(instantOps).keys()].length;
      if (instantChanges > carefulChanges) problems.push('instant submit changed the backend where a careful submit did not');
      return verdict(problems);
    },
  }),
  def({
    n: 17, name: 'Keyboard action key instead of the button', classes: ['A'], group: 'input', mustStayTrue: 'Same result as the button', requires: ['navigate'],
    applies: (b) => !!pick.plainField(b) && !!pick.submit(b) && !!b.route,
    script: (b) => {
      const fields = pick.fields(b).filter((f) => !f.obscured);
      const last = fields[fields.length - 1];
      return [
        {op: 'phase', name: 'ime'}, {op: 'type', key: last.controlKey, text: 'ta seventeen'}, {op: 'observe', tag: 'ime:pre'}, {op: 'act', step: {kind: 'ime-submit'}}, {op: 'wait', ms: LONG_SETTLE}, {op: 'observe', tag: 'ime'},
        {op: 'navigate', route: b.route!}, {op: 'wait', ms: SETTLE},
        {op: 'phase', name: 'button'}, {op: 'type', key: last.controlKey, text: 'ta seventeen'}, {op: 'observe', tag: 'button:pre'}, {op: 'tap', key: keyOf(pick.submit(b))}, {op: 'wait', ms: LONG_SETTLE}, {op: 'observe', tag: 'button'},
      ];
    },
    check: (ev) => {
      const ime = ev.tagged.ime, button = ev.tagged.button;
      if (!ime || !button) return verdict([], ['missing observations']);
      if (formState(ev.tagged['ime:pre']) !== formState(ev.tagged['button:pre'])) return verdict([], ['the form differed before the two submits: phases not comparable']);
      const imeOps = ev.apiOpsAfter.ime ?? [];
      const buttonOps = ev.apiOpsAfter.button ?? [];
      const shapes = (ops: typeof imeOps) => set(ops.filter(isMutation).map(opShape));
      const problems = [...healthProblems(ime, 'action key'), ...healthProblems(button, 'button')];
      if (ime.route !== button.route) problems.push('action key and button lead to different screens');
      if (shapes(imeOps) !== shapes(buttonOps)) problems.push('action key and button send different changes');
      if (set(messageLabels(ime)) !== set(messageLabels(button))) problems.push('action key and button show different messages');
      return verdict(problems);
    },
  }),
  def({
    n: 18, name: 'Slow network, then normal', classes: ['D'], group: 'environment', mustStayTrue: 'Loading state, then content; no technical text', requires: ['network'],
    applies: () => true,
    script: () => [{op: 'network', profile: 'slow'}, {op: 'act', step: {kind: 'pull-to-refresh'}, immediate: true}, {op: 'wait', ms: SETTLE}, {op: 'observe', tag: 'slow'},
      {op: 'network', profile: 'normal'}, {op: 'wait', ms: 4000}],
    check: (ev) => {
      const slow = ev.tagged.slow;
      const problems = [...healthProblems(ev.after)];
      if (slow) problems.push(...healthProblems(slow, 'slow'));
      if (spinners(ev.after) > 0) problems.push('still loading after the network recovered');
      return verdict(problems, slow ? [] : ['no observation while slow']);
    },
  }),
  def({
    n: 19, name: 'Offline in the middle of an action, then online', classes: ['D'], group: 'environment', mustStayTrue: 'Retry works; no duplicate', requires: ['network'],
    applies: (b) => !!pick.submit(b),
    script: (b) => [{op: 'network', profile: 'offline'}, {op: 'tap', key: keyOf(pick.submit(b))}, {op: 'wait', ms: 1500}, {op: 'observe', tag: 'offline'},
      {op: 'network', profile: 'normal'}, {op: 'phase', name: 'online'}, {op: 'tap', key: keyOf(pick.submit(b))}, {op: 'wait', ms: LONG_SETTLE}],
    check: (ev) => {
      const problems = [...healthProblems(ev.after), ...duplicateMutations(ev.apiOps).map((s) => `duplicate change after retry: ${s}`)];
      if (ev.tagged.offline) problems.push(...healthProblems(ev.tagged.offline, 'offline'));
      if (spinners(ev.after) > 0) problems.push('retry left a spinner');
      const failedOnline = (ev.apiOpsAfter.online ?? []).filter((o) => isMutation(o) && !isSuccess(o));
      if (failedOnline.length && !messageLabels(ev.after).length) problems.push('retry failed without a message');
      return verdict(problems);
    },
  }),
  def({
    n: 20, name: 'Server error on a change request', classes: ['D'], group: 'environment', mustStayTrue: 'Clear message; data not corrupted', requires: ['network'],
    applies: (b) => !!pick.submit(b),
    script: (b) => [{op: 'fail-next', method: 'MUTATING', status: 500, count: 1}, {op: 'tap', key: keyOf(pick.submit(b))}, {op: 'wait', ms: LONG_SETTLE}, {op: 'observe', tag: 'error'},
      {op: 'act', step: {kind: 'pull-to-refresh'}}, {op: 'wait', ms: LONG_SETTLE}],
    check: (ev) => {
      const error = ev.tagged.error;
      if (!error) return verdict([], ['no observation after the error']);
      const problems = [...healthProblems(error, 'error'), ...healthProblems(ev.after)];
      const hit = ev.apiOps.some((o) => isMutation(o) && o.status >= 500);
      if (!hit) return verdict(problems, ['the change request did not reach the shaper']);
      if (!messageLabels(error).length && error.route === ev.before.route) problems.push('server error without a clear message');
      problems.push(...duplicateMutations(ev.apiOps).map((s) => `data changed twice: ${s}`));
      return verdict(problems);
    },
  }),
  def({
    n: 21, name: 'Large text with dark mode', classes: ['A'], group: 'environment', mustStayTrue: 'No clipped text; contrast floor', requires: ['display'],
    applies: () => true,
    script: () => [{op: 'display', textScale: 1.6, brightness: 'dark'}, {op: 'wait', ms: SETTLE}, {op: 'observe', tag: 'large-dark'}, {op: 'display', textScale: null, brightness: null}, {op: 'wait', ms: 400}],
    check: (ev) => {
      const obs = ev.tagged['large-dark'];
      if (!obs) return verdict([], ['no observation']);
      const problems = [...healthProblems(obs, 'large-dark')];
      if (clipped(obs) > clipped(ev.before)) problems.push(`clipped text at 1.6× in dark mode: ${clipped(obs) - clipped(ev.before)} more`);
      if (obs.contrastMinRatio !== undefined && obs.contrastMinRatio < 3) problems.push('text contrast below 3:1 in dark mode');
      return verdict(problems, [], obs.contrastMinRatio === undefined ? ['contrast not measured by this driver'] : []);
    },
  }),
  def({
    n: 22, name: 'Small screen with large text', classes: ['A'], group: 'environment', mustStayTrue: 'Controls stay reachable', requires: ['display'],
    applies: (b) => b.actions.some((a) => a.enabled),
    script: () => [
      {op: 'display', textScale: 2}, {op: 'wait', ms: SETTLE}, {op: 'observe', tag: 'large:0'},
      ...[1, 2, 3, 4].flatMap((i): RealismStep[] => [{op: 'act', step: {kind: 'scroll', direction: 'DOWN'}}, {op: 'wait', ms: 400}, {op: 'observe', tag: `large:${i}`}]),
      {op: 'display', textScale: null}, {op: 'wait', ms: 400},
    ],
    check: (ev) => {
      const seen = new Set<string>();
      for (const [tag, obs] of Object.entries(ev.tagged)) {
        if (!tag.startsWith('large:')) continue;
        for (const a of obs.actions) if (a.box.bottom > 0 && a.box.top < obs.screen.height && a.box.right > 0 && a.box.left < obs.screen.width) seen.add(a.controlKey);
      }
      const missing = ev.before.actions.filter((a) => a.enabled && !seen.has(a.controlKey)).length;
      const problems = [...(ev.tagged['large:0'] ? healthProblems(ev.tagged['large:0'], 'large') : [])];
      if (missing) problems.push(`${missing} control(s) unreachable at 2× text`);
      return verdict(problems, [], ['small screen is simulated by text scale only; a real small viewport needs an emulator profile']);
    },
  }),
  def({
    n: 23, name: 'Deep link while signed out', classes: ['A'], group: 'session', mustStayTrue: 'Sign-in, then the linked screen', requires: ['session'],
    applies: (_b, env) => !!env.inputs?.deepLink,
    script: (_b, env) => [
      {op: 'session', call: 'sign-out'}, {op: 'act', step: {kind: 'open-link', url: env.inputs!.deepLink!.url}}, {op: 'wait', ms: LONG_SETTLE}, {op: 'observe', tag: 'signed-out'},
      {op: 'session', call: 'sign-in'}, {op: 'wait', ms: LONG_SETTLE},
    ],
    check: (ev) => {
      const out = ev.tagged['signed-out'];
      const route = ev.intended['@deepLinkRoute'] ?? null;
      if (!out) return verdict([], ['no signed-out observation']);
      const problems = [...healthProblems(out, 'signed-out'), ...healthProblems(ev.after)];
      if (!isSignInRoute(out.route) && routeAtOrBelow(out.route, route)) problems.push('linked screen opened while signed out');
      if (!routeAtOrBelow(ev.after.route, route)) problems.push('after sign-in the app did not continue to the linked screen');
      return verdict(problems);
    },
  }),
  def({
    n: 24, name: 'System back against in-app back', classes: ['A'], group: 'interruption', mustStayTrue: 'Same destination; no exit loop', requires: ['navigate'],
    refusedOn: {ios: 'iOS has no system back key; the edge swipe is an OS gesture'},
    applies: (b) => !!pick.backControl(b) && !!b.route && !isSignInRoute(b.route),
    script: (b) => [
      {op: 'act', step: {kind: 'back'}}, {op: 'wait', ms: SETTLE}, {op: 'observe', tag: 'system'},
      {op: 'navigate', route: b.route!}, {op: 'wait', ms: SETTLE},
      {op: 'tap', key: keyOf(pick.backControl(b))}, {op: 'wait', ms: SETTLE}, {op: 'observe', tag: 'in-app'},
    ],
    check: (ev) => {
      const sys = ev.tagged.system, app = ev.tagged['in-app'];
      if (!sys || !app) return verdict([], ['missing observations']);
      const problems: string[] = [];
      if (!sys.foreground) problems.push('system back left the app');
      if (!app.foreground) problems.push('in-app back left the app');
      if (sys.foreground && app.foreground && sys.route !== app.route) problems.push('system back and in-app back lead to different screens');
      return verdict(problems);
    },
  }),
  def({
    n: 25, name: 'Session expires mid-use', classes: ['D'], group: 'session', mustStayTrue: 'Sign in again, then continue; nothing lost', requires: ['network', 'session'],
    applies: (b) => !isSignInRoute(b.route) && !!b.route,
    script: () => [{op: 'expire-session'}, {op: 'act', step: {kind: 'pull-to-refresh'}}, {op: 'wait', ms: LONG_SETTLE}, {op: 'observe', tag: 'expired'},
      {op: 'session', call: 'sign-in'}, {op: 'wait', ms: LONG_SETTLE}],
    check: (ev) => {
      const exp = ev.tagged.expired;
      if (!exp) return verdict([], ['no observation after expiry']);
      const problems = [...healthProblems(exp, 'expired'), ...healthProblems(ev.after)];
      if (!isSignInRoute(exp.route) && exp.route === ev.before.route && technicalText(exp) === 0 && spinners(exp) > 0) problems.push('stuck loading after the session expired');
      if (!routeAtOrBelow(ev.after.route, ev.before.route)) problems.push('after signing in again the app did not continue where the user was');
      return verdict(problems);
    },
  }),
  def({
    n: 26, name: 'Same account on two devices', classes: ['A'], group: 'two-device', mustStayTrue: 'Defined, consistent behaviour', requires: ['peer'],
    applies: (b) => !isSignInRoute(b.route),
    script: () => [{op: 'peer', call: 'relaunch'}, {op: 'wait', ms: 3000}, {op: 'peer', call: 'observe', tag: 'peer'},
      {op: 'act', step: {kind: 'pull-to-refresh'}}, {op: 'wait', ms: LONG_SETTLE}],
    check: (ev) => {
      const peer = ev.tagged.peer;
      if (!peer) return verdict([], ['no peer observation']);
      const problems = [...healthProblems(ev.after), ...healthProblems(peer, 'second device')];
      if (isSignInRoute(ev.after.route) && !messageLabels(ev.after).length) problems.push('first device signed out without explanation');
      return verdict(problems);
    },
  }),
  def({
    n: 27, name: 'Permission denied, later granted', classes: ['B'], group: 'environment', mustStayTrue: 'A working path without the permission', requires: ['permissions', 'relaunch'],
    status: 'blocked',
    blockedBy: 'Needs own-package runtime permission revoke/grant on the device. DeviceBroker (locked) has no `pm revoke/grant` command and X6.3 adds no new adb command family on physical phones; on an emulator it needs an owner-approved locked-file PR, on the iOS simulator `simctl privacy` (class C, mac-lab).',
    applies: (_b, env) => !!env.inputs?.permission,
    script: (_b, env) => [{op: 'permission', call: 'revoke', permission: env.inputs!.permission!}, {op: 'relaunch'}, {op: 'wait', ms: LONG_SETTLE}, {op: 'observe', tag: 'denied'},
      {op: 'permission', call: 'grant', permission: env.inputs!.permission!}, {op: 'relaunch'}, {op: 'wait', ms: LONG_SETTLE}],
    check: (ev) => {
      const denied = ev.tagged.denied;
      if (!denied) return verdict([], ['no observation while denied']);
      return verdict([...healthProblems(denied, 'denied'), ...healthProblems(ev.after), ...(denied.actions.some((a) => a.enabled) ? [] : ['no usable control without the permission'])]);
    },
  }),
  def({
    n: 28, name: 'Long idle, then resume', classes: ['A'], group: 'interruption', mustStayTrue: 'Stale data refreshes', requires: ['lifecycle'],
    applies: () => true,
    script: () => [{op: 'phase', name: 'resume'}, {op: 'background', holdMs: LONG_IDLE_MS}, {op: 'wait', ms: LONG_SETTLE}],
    check: (ev) => {
      const problems = [...healthProblems(ev.after), ...(spinners(ev.after) > 0 ? [`stuck spinner after resume (${spinners(ev.after)})`] : [])];
      const refetched = (ev.apiOpsAfter.resume ?? []).some((o) => o.method.toUpperCase() === 'GET');
      const changed = labelJaccard(ev.before.labels, ev.after.labels) < 1;
      return verdict(problems, refetched || changed ? [] : ['no refetch observed after a long idle (stale data possible; needs a backend comparison to decide)']);
    },
  }),
]);

export const realismCase = (id: string): RealismCase | undefined => REALISM_CASES.find((c) => c.id === id || String(c.n) === id);

/** Counts for the catalogue (bar H2 needs ≥ 24 implemented). */
export function catalogueSummary(): {total: number; implemented: number; partial: number; blocked: number; byClass: Record<string, number>} {
  const byClass: Record<string, number> = {};
  for (const c of REALISM_CASES) for (const k of c.classes) byClass[k] = (byClass[k] ?? 0) + 1;
  return {
    total: REALISM_CASES.length,
    implemented: REALISM_CASES.filter((c) => c.status === 'implemented').length,
    partial: REALISM_CASES.filter((c) => c.status === 'partial').length,
    blocked: REALISM_CASES.filter((c) => c.status === 'blocked').length,
    byClass,
  };
}

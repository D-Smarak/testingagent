// Works out and tries the cases of the derived test types (contracts/src/derived-tests.ts). Called by runScenario for one
// scenario; requests, values and findings go through the tools it gets, so the rules for "no verdict" stay in one place.
import crypto from 'node:crypto';
import {allPairs, boundaryCases, combinationText, evaluateExpression, fillTemplate, judgeCheck, judgeIntegrity, jsonPath, leaveOut, pathTo,
  type ApiRequestStep, type ApiScenario, type ApiScenarioStep, type Combination, type Derived} from '../../../../contracts/src/index.ts';
import {findTextLeaks} from '../web/page-oracles.ts';
import type {FormAnswer, FormTry} from '../web/pages.ts';
import {redactText} from '../../shared/redact.ts';

export type CaseRow = {name: string; expected: string; got: string; result: 'ok' | 'finding' | 'no-verdict'};
export type Answer = {status: number; text: string; json: unknown};
export type DerivedTools = {
  values: Record<string, unknown>;
  /** A preparing step: throws when it does not work. */
  prepare: (step: ApiScenarioStep) => Promise<void>;
  /** A request whose answer is judged here. Throws when there is no answer to judge (nothing, or too many requests). */
  send: (step: ApiRequestStep) => Promise<Answer>;
  /** The requests at the same moment; `nth` counts them from 1. An answer that says nothing (none, or too many requests) is `undefined`. */
  together: (steps: ApiRequestStep[]) => Promise<(Answer | undefined)[]>;
  keep: (step: ApiRequestStep, json: unknown) => void;
  form: (attempt: FormTry, label: string) => Promise<FormAnswer>;
  fail: (defectClass: string, signature: string, text: string, at?: string) => void;
  pass: (defectClass: string, at?: string) => void;
  /** True for an error that means "no verdict"; every other error ends the job. */
  noVerdict: (e: unknown) => boolean;
};
type Outcome = {rows: CaseRow[]; open?: string};

const ERROR_TEXT = /\b[A-Z][A-Za-z]*(?:Error|Exception)\b:? .{3,}|\b(?:psycopg|asyncpg|sqlalchemy|django\.db|sqlite3?)\b.{0,80}|\bSELECT .{1,80} FROM \w+|\b(?:syntax error at or near|violates \w+[ -]\w* ?constraint)\b.{0,80}|\/(?:srv|usr|home|app|opt)\/[\w./-]+\.(?:py|js|ts|rb|php|java)\b/;
/** Text for programmers in an answer, or undefined. */
export function technicalText(text: string): string | undefined {
  const plain = text.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, '\n').replace(/&quot;/g, '"').replace(/&#x?\w+;|&\w+;/g, ' ');
  const own = ERROR_TEXT.exec(plain)?.[0].replace(/\s+/g, ' ').trim();
  return own ? redactText(own).slice(0, 160) : findTextLeaks(plain)[0];
}
/** A sentence in the answer that a person or a program can use. */
export function reasonOf(r: Answer): string | undefined {
  if (r.json === undefined) return /[A-Za-z]{3}/.test(r.text.replace(/<(script|style)[\s\S]*?<\/\1>|<[^>]*>/gi, '')) ? 'text' : undefined;
  const look = (v: unknown, depth = 0): string | undefined => {
    if (!v || typeof v !== 'object' || depth > 5) return undefined;
    for (const [k, x] of Object.entries(v)) {
      const found = typeof x === 'string' ? /^(message|msg|detail|error|error_description|title|reason)$/i.test(k) && /[A-Za-z]{3}/.test(x) ? x : undefined : look(x, depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  return look(r.json);
}
/** The same signature with other characters at its end, so that its form stays right. */
export const wrongSignature = (s: string) => s.replace(/[0-9A-Za-z]{1,8}(?=[^0-9A-Za-z]*$)/, end => [...end].map(c => c === '0' ? '1' : '0').join(''));
const undecided = (message: string) => Object.assign(Error(message), {noVerdict: true});
const succeeded = (r: Answer) => r.status >= 200 && r.status < 300;
const refused = (r: Answer) => r.status >= 400 && r.status < 500;

export async function runDerived(s: ApiScenario, t: DerivedTools): Promise<Outcome> {
  const rows: CaseRow[] = [];
  let open: string | undefined, number = 0;
  // Digits only, so that it fits names, codes in capitals and numbers alike.
  const salt = String((parseInt(String(t.values.run).slice(0, 8), 16) || 0) % 1_000_000).padStart(6, '0');
  /** One case with values of its own. A case without an answer stays open and does not stop the others. */
  const one = async (name: string, expected: string, go: () => Promise<{got: string; found?: boolean}>) => {
    const saved = {...t.values};
    t.values.case = `${salt}${String(++number).padStart(2, '0')}`;
    try {
      const {got, found} = await go();
      rows.push({name, expected, got: redactText(got).slice(0, 300), result: found ? 'finding' : 'ok'});
      return !found;
    } catch (e) {
      if (!t.noVerdict(e)) throw e;
      const reason = redactText((e as Error).message).slice(0, 300);
      rows.push({name, expected, got: reason, result: 'no-verdict'});
      open ??= `${name}: ${reason}`;
      return undefined;
    } finally {
      for (const k of Object.keys(t.values)) if (!Object.hasOwn(saved, k)) delete t.values[k];
      Object.assign(t.values, saved);
    }
  };
  const prepare = async (steps: ApiScenarioStep[]) => { for (const x of steps) await t.prepare(x); };
  type Unchanged = Derived['negative']['unchanged'];
  const figures = async (list: Unchanged) => {
    const out: string[] = [];
    for (const u of list) {
      const r = await t.send(u.look), v = jsonPath(r.json, u.value);
      if (!succeeded(r) || v === undefined) throw Object.assign(Error(`${u.look.path} answered ${r.status} without ${u.value}`), {noVerdict: true});
      out.push(JSON.stringify(v));
    }
    return out;
  };
  const changedBy = (list: Unchanged, was: string[], now: string[]) => {
    const i = was.findIndex((v, n) => v !== now[n]);
    return i < 0 ? undefined : `${list[i].value} of ${list[i].look.path} went from ${was[i].slice(0, 60)} to ${now[i].slice(0, 60)}`;
  };
  /** Judges a request that has to be refused. */
  const mustRefuse = async (name: string, request: ApiRequestStep, unchanged: Unchanged, classes: {accepted: string; crash: string; changed: string}, strict: boolean) => {
    const was = await figures(unchanged), r = await t.send(request);
    const allowed = request.expect.status;
    const wrongs: string[] = [];
    const found = (defectClass: string, signature: string, text: string) => { wrongs.push(text); t.fail(defectClass, signature, text); };
    const technical = strict ? technicalText(r.text) : undefined;
    if (technical) found('raw-error-shown', technical, `${name}: the answer shows technical text: ${technical}`);
    if (r.status >= 500) found(classes.crash, name, `${name}: answered ${r.status} instead of a refusal`);
    else if (allowed ? !allowed.includes(r.status) : !refused(r)) { if (!technical) found(classes.accepted, name, `${name}: answered ${r.status}, expected ${allowed ? allowed.join(' or ') : 'a refusal (4xx)'}`); }
    else if (strict && !technical && refused(r) && !reasonOf(r)) found('no-reason-given', name, `${name}: refused with ${r.status} but without a reason`);
    if (succeeded(r) && !allowed?.includes(r.status)) return {got: `${r.status}`, found: true}; // It was accepted; that it changed something is the same finding.
    const change = changedBy(unchanged, was, await figures(unchanged));
    if (change) found(classes.changed, name, `${name}: refused with ${r.status}, but ${change}`);
    return {got: wrongs.join('; ') || `${r.status} ${reasonOf(r) ?? ''}`.trim(), found: wrongs.length > 0};
  };

  const suites: {[K in keyof Derived]: (d: Derived[K]) => Promise<void>} = {
    negative: async d => {
      for (const w of d.wrong) await one(w.name, 'refused with a reason', async () => {
        await prepare(d.before);
        await prepare(w.before);
        return mustRefuse(w.name, w.request, d.unchanged, {accepted: 'wrong-input-accepted', crash: 'wrong-input-crashes', changed: 'refused-but-changed'}, true);
      });
    },

    'boundary-value': async d => {
      for (const c of boundaryCases(d, Number(salt))) await one(c.shown, c.accept ? 'accepted' : 'refused', async () => {
        await prepare(d.before);
        t.values.value = c.value;
        if (!c.accept) return mustRefuse(c.shown, d.request, d.unchanged, {accepted: 'boundary-accepted', crash: 'boundary-crashes', changed: 'boundary-refused-but-changed'}, false);
        const r = await t.send(d.request);
        if (!(d.request.expect.status ? d.request.expect.status.includes(r.status) : succeeded(r))) {
          const text = `${c.shown}: allowed, but answered ${r.status}${reasonOf(r) ? ` "${reasonOf(r)}"` : ''}`;
          t.fail(r.status >= 500 ? 'boundary-crashes' : 'boundary-refused', c.shown, text);
          return {got: text, found: true};
        }
        t.keep(d.request, r.json);
        for (const k of d.checks) {
          const v = judgeCheck(k, {...t.values, answer: r.json});
          if (v.status === 'blocked') throw Object.assign(Error(`${k.name}: ${v.detail}`), {noVerdict: true});
          if (v.status === 'passed') continue;
          t.fail('boundary-result-wrong', `${c.shown} ${k.name}`, `${c.shown}: ${k.means}: ${v.detail}`);
          return {got: `${k.means}: ${v.detail}`, found: true};
        }
        return {got: String(r.status)};
      });
    },

    pairwise: async d => {
      const names = d.factors.map(f => f.name);
      let allowedSeen = false;
      /** What is wrong with one combination, or undefined. */
      const attempt = async (c: Combination): Promise<{class: string; text: string} | undefined> => {
        // `before` can use the options, for example to work out what this combination must cost.
        Object.assign(t.values, c);
        await prepare(d.before);
        Object.assign(t.values, c);
        const allowed = !d.allowed || evaluateExpression(d.allowed, {...t.values}) === true;
        const r = await t.send(leaveOut(d.request, c));
        if (!allowed) return refused(r) ? undefined : {class: 'forbidden-combination-accepted', text: `not allowed, but answered ${r.status}`};
        allowedSeen = true;
        if (!succeeded(r)) return {class: 'combination-wrong', text: `answered ${r.status}${reasonOf(r) ? ` "${reasonOf(r)}"` : ''}`};
        t.keep(d.request, r.json);
        for (const k of d.checks) {
          const v = judgeCheck(k, {...t.values, answer: r.json});
          // An empty result is an answer; another check says whether it should be empty.
          if (v.status === 'blocked' && !(k.each && v.detail.endsWith('no matching record to judge'))) throw Object.assign(Error(`${k.name}: ${v.detail}`), {noVerdict: true});
          if (v.status === 'failed') return {class: 'combination-wrong', text: `${k.means}: ${v.detail}`};
        }
        return undefined;
      };
      const known: Combination[] = [];
      for (const c of allPairs(d.factors)) await one(combinationText(c), !d.allowed ? 'right' : 'as declared', async () => {
        const wrong = await attempt(c);
        if (!wrong) return {got: 'right'};
        const covered = known.find(k => Object.keys(k).every(n => k[n] === c[n]));
        if (covered) return {got: `${wrong.text} (same cause: ${combinationText(covered)})`, found: true};
        // Which options matter: with another value there, the result is right.
        const cause: string[] = [];
        for (const f of d.factors) {
          let matters = false;
          for (const other of f.values.filter(v => v !== c[f.name]).slice(0, 3)) if (!matters && !await attempt({...c, [f.name]: other})) matters = true;
          if (matters) cause.push(f.name);
        }
        const least = Object.fromEntries((cause.length ? cause : names).map(n => [n, c[n]]));
        known.push(least);
        t.fail(wrong.class, combinationText(least), `${combinationText(c)}: ${wrong.text}${cause.length ? `. It depends on ${cause.join(' and ')}` : '. No single option changes it'}`);
        return {got: wrong.text, found: true};
      });
      if (!allowedSeen) open ??= 'no allowed combination was tried';
    },

    'state-transition': async d => {
      const event = (name: string) => d.events.find(e => e.name === name)!;
      const look = async () => {
        const r = await t.send(d.look);
        if (!succeeded(r)) throw Object.assign(Error(`the state cannot be read: ${r.status}`), {noVerdict: true});
        const holds = d.states.filter(x => evaluateExpression(x.is, {...t.values, it: r.json}) === true).map(x => x.name);
        return holds.length === 1 ? holds[0] : holds.length ? `both ${holds.join(' and ')}` : 'none of the declared states';
      };
      const fire = async (name: string) => { await prepare(event(name).before); return t.send(event(name).request); };
      const unreachable = new Map<string, string>();
      const bad = (defectClass: string, signature: string, text: string) => { t.fail(defectClass, signature, text); return {got: text, found: true}; };
      const wayTo = (x: string) => pathTo(d, x)!;
      for (const from of d.states.filter(x => wayTo(x.name)).sort((a, b) => wayTo(a.name).length - wayTo(b.name).length)) for (const e of d.events) {
        const allowed = e.from.includes(from.name), again = !allowed && e.to === from.name, move = `${from.name} -> ${e.to}`;
        await one(`${e.name}: ${move}`, allowed ? `becomes ${e.to}` : again ? `stays ${from.name}` : 'refused', async () => {
          if (unreachable.has(from.name)) throw Object.assign(Error(unreachable.get(from.name)), {noVerdict: true});
          await prepare(d.create);
          for (const step of wayTo(from.name)) {
            const r = await fire(step);
            if (succeeded(r)) { t.keep(event(step).request, r.json); continue; }
            unreachable.set(from.name, `the state ${from.name} was not reached: ${step} answered ${r.status}`);
            // It is allowed here and may have worked in its own case, so a crash now is a finding, not a failed preparation.
            if (r.status >= 500) t.fail('transition-crashes', step, `${step} is allowed, but answered ${r.status} for another thing of the same kind`);
            throw Object.assign(Error(unreachable.get(from.name)), {noVerdict: true});
          }
          const start = await look();
          if (start !== from.name) {
            unreachable.set(from.name, `the state ${from.name} was not reached: it is ${start}`);
            // The way there is a case of its own; only the first state has none.
            throw Object.assign(Error(unreachable.get(from.name)), {noVerdict: true});
          }
          const r = await fire(e.name);
          if (r.status >= 500) return bad('transition-crashes', move, `${e.name} on ${from.name} answered ${r.status}`);
          const now = await look();
          if (allowed) {
            if (!succeeded(r)) return bad('allowed-transition-refused', move, `${e.name} on ${from.name} is allowed, but answered ${r.status}${reasonOf(r) ? ` "${reasonOf(r)}"` : ''}`);
            return now === e.to ? {got: now} : bad('wrong-state', move, `after ${e.name} on ${from.name} it is ${now}, expected ${e.to}`);
          }
          if (now !== from.name) return bad('forbidden-transition', move, `${e.name} on ${from.name} answered ${r.status} and it became ${now}`);
          if (!again && succeeded(r)) return bad('forbidden-transition', move, `${e.name} on ${from.name} is not allowed, but answered ${r.status}`);
          return {got: `${r.status}, stays ${now}`};
        });
      }
    },

    'form-validation': async d => {
      const fill = (f: Derived['form-validation']['fields'][number], value?: string) => ({name: f.name, at: f.at, as: f.as, value: value ?? f.valid});
      const attempt = (label: string, change?: {field: string; value: string}) => {
        const fields = d.fields.map(f => fill(f, change?.field === f.name ? change.value : undefined));
        return t.form(fillTemplate({role: d.role, viewport: d.viewport, open: d.open, fields, submit: d.submit, accepted: d.accepted, wrong: change?.field}, t.values), label);
      };
      // Refusals prove nothing when the form refuses everything, so the right values come first.
      const works = await one('all values right', 'accepted', async () => {
        const r = await attempt('right');
        if (r.accepted) return {got: r.accepted};
        const text = `the right values are not accepted${r.reason ? `: "${r.reason}"` : ''}${r.disabled ? '; the button stays disabled' : ''}`;
        t.fail('valid-input-refused', 'all values right', text);
        return {got: text, found: true};
      });
      if (!works) { open ??= 'the form does not accept right values, so its refusals prove nothing'; return; }
      for (const f of d.fields) for (const value of [...f.required ? [''] : [], ...f.wrong]) {
        const shown = `${f.name}: ${value === '' ? f.as === 'tick' ? 'not ticked' : 'empty' : `"${value.length > 40 ? `${value.slice(0, 30)}… (${value.length} characters)` : value}"`}`;
        await one(shown, 'refused with a reason next to it', async () => {
          const r = await attempt(shown, {field: f.name, value});
          if (r.impossible) return {got: 'the field does not take this value'};
          if (r.accepted) { t.fail('invalid-input-accepted', shown, `${shown} is accepted (${r.accepted})`); return {got: `accepted: ${r.accepted}`, found: true}; }
          const wrongs: string[] = [];
          if (!r.reason && !r.disabled) { wrongs.push('no reason shown'); t.fail('no-reason-shown', shown, `${shown}: nothing happens and no reason is shown`); }
          for (const lost of r.lost) { wrongs.push(`${lost} was emptied`); t.fail('input-lost', lost, `${shown}: after the refusal the field ${lost} is not what was typed`); }
          return {got: wrongs.join('; ') || (r.reason ? `refused: ${r.reason}` : 'the button stays disabled'), found: wrongs.length > 0};
        });
      }
    },

    'data-integrity': async d => {
      for (const r of d.rules) await one(`${r.kind} ${r.at}`, r.kind === 'row' ? r.means : 'holds for every row', async () => {
        const v = judgeIntegrity(r, t.values);
        if (v.status === 'blocked') throw Object.assign(Error(v.detail), {noVerdict: true});
        if (v.status === 'passed') { t.pass(v.defectClass, r.at); return {got: `holds for ${v.judged} rows`}; }
        const examples = redactText(JSON.stringify(v.examples)).slice(0, 220);
        t.fail(v.defectClass, `${r.kind} ${r.at}`, `${v.detail}, for example ${examples}`, r.at);
        return {got: `${v.detail}: ${examples}`, found: true};
      });
    },

    webhook: async d => {
      const state = async () => {
        const r = await t.send(d.look);
        if (!succeeded(r)) throw undecided(`the effect cannot be read: ${r.status}`);
        const [waiting, done] = [d.waiting, d.done].map(rule => evaluateExpression(rule, {...t.values, it: r.json}) === true);
        return waiting === done ? 'neither waiting nor done' : done ? 'done' : 'waiting';
      };
      const start = async () => {
        await prepare(d.create);
        const now = await state();
        if (now !== 'waiting') throw undecided(`before the message it is ${now}`);
      };
      const bad = (defectClass: string, signature: string, text: string) => { t.fail(defectClass, signature, text); return {got: text, found: true}; };
      const name = Object.keys(d.deliver.headers!).find(h => h.toLowerCase() === d.signature.toLowerCase())!;
      // When the genuine message does nothing, a forged one that does nothing proves nothing.
      const works = await one('genuine message', 'done', async () => {
        await start();
        const r = await t.send(d.deliver), now = await state();
        if (r.status >= 500) return bad('webhook-crashes', 'genuine message', `the genuine message answered ${r.status}`);
        return succeeded(r) && now === 'done' ? {got: `${r.status}, done`} : bad('webhook-not-processed', 'genuine message', `the genuine message answered ${r.status} and it is ${now}`);
      });
      if (!works) { open ??= 'the genuine message has no effect, so refused ones prove nothing'; return; }
      const forged: [string, () => ApiRequestStep][] = [
        ['message without a signature', () => ({...d.deliver, headers: Object.fromEntries(Object.entries(d.deliver.headers!).filter(([h]) => h !== name))})],
        ['message with a wrong signature', () => {
          const right = fillTemplate(d.deliver.headers![name], t.values), wrong = wrongSignature(right);
          if (wrong === right) throw undecided('the signature cannot be changed');
          return {...d.deliver, headers: {...d.deliver.headers, [name]: wrong}};
        }],
        ['message changed after signing', () => {
          const body = fillTemplate(d.deliver.body, t.values), altered = fillTemplate(d.altered, t.values);
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw undecided('the message is not an object');
          if (Object.entries(altered).every(([k, v]) => JSON.stringify((body as any)[k]) === JSON.stringify(v))) throw undecided('`altered` changes nothing');
          return {...d.deliver, body: {...body, ...altered}};
        }],
      ];
      for (const [what, make] of forged) await one(what, 'no effect', async () => {
        await start();
        const r = await t.send(make()), now = await state();
        if (r.status >= 500) return bad('webhook-crashes', what, `the ${what} answered ${r.status}`);
        return now === 'waiting' ? {got: `${r.status}, no effect`} : bad('webhook-signature-ignored', what, `the ${what} was believed: answered ${r.status}, and it is ${now}`);
      });
      await one('message delivered twice', 'one effect', async () => {
        await start();
        const first = await t.send(d.deliver);
        if (!succeeded(first)) throw undecided(`the first delivery answered ${first.status}`);
        const was = await figures(d.once), r = await t.send(d.deliver), change = changedBy(d.once, was, await figures(d.once)), now = await state();
        if (r.status >= 500) return bad('webhook-crashes', 'second delivery', `the second delivery answered ${r.status}`);
        if (change || now !== 'done') return bad('webhook-processed-twice', 'second delivery', `after the second delivery ${change ?? `it is ${now}`}`);
        return {got: `${r.status}, nothing changed`};
      });
      for (const m of d.more) await one(m.name, m.then === 'done' ? 'done' : 'no effect', async () => {
        await start();
        await prepare(m.before);
        const r = await t.send(d.deliver), now = await state();
        if (r.status >= 500) return bad('webhook-crashes', m.name, `${m.name}: answered ${r.status}`);
        return now === m.then ? {got: `${r.status}, ${now}`} : bad('webhook-wrong-effect', m.name, `${m.name}: answered ${r.status} and it is ${now}, expected ${m.then}`);
      });
    },

    idempotency: async d => {
      const bad = (defectClass: string, signature: string, text: string) => { t.fail(defectClass, signature, text); return {got: text, found: true}; };
      const named = (r: Answer) => JSON.stringify(d.same.map(p => jsonPath(r.json, p) ?? null));
      /** Sends the first request of a case; without its success there is nothing to repeat. */
      const first = async () => {
        t.values.key = crypto.randomUUID();
        await prepare(d.before);
        const r = await t.send(d.request);
        if (!succeeded(r)) throw undecided(`the first request answered ${r.status}${reasonOf(r) ? ` "${reasonOf(r)}"` : ''}`);
        const missing = d.same.find(p => jsonPath(r.json, p) === undefined);
        if (missing) throw undecided(`the first answer has no ${missing}`);
        t.keep(d.request, r.json);
        return {name: named(r), was: await figures(d.once)};
      };
      await one('same request, same key', 'the first answer, one effect', async () => {
        const f = await first(), r = await t.send(d.request), change = changedBy(d.once, f.was, await figures(d.once));
        if (r.status >= 500) return bad('retry-crashes', 'same request', `the repeated request answered ${r.status}`);
        if (change) return bad('duplicate-on-retry', 'same request', `the repeated request had an effect: ${change}`);
        if (!succeeded(r)) return d.request.expect.status?.includes(r.status) ? {got: `${r.status}`}
          : bad('retry-refused', 'same request', `the repeated request answered ${r.status}${reasonOf(r) ? ` "${reasonOf(r)}"` : ''} instead of the first answer`);
        return named(r) === f.name ? {got: `${r.status}, the same answer`} : bad('duplicate-on-retry', 'same request', `the repeated request made another one: ${named(r)} after ${f.name}`);
      });
      if (d.other) await one('other request, same key', 'refused', async () => {
        const f = await first(), r = await t.send(d.other!), change = changedBy(d.once, f.was, await figures(d.once));
        if (r.status >= 500) return bad('retry-crashes', 'other request', `another request with the same key answered ${r.status}`);
        const expected = d.other!.expect.status ? d.other!.expect.status.includes(r.status) : refused(r);
        if (expected && !change) return {got: `${r.status} ${reasonOf(r) ?? ''}`.trim()};
        return bad('key-reused-for-other-request', 'other request', `another request with the same key answered ${r.status}${change ? `, and ${change}` : named(r) === f.name ? ' with the first answer, so the sender believes it was done' : ''}`);
      });
      if (d.stranger) await one('same key, another person', 'not the first answer', async () => {
        const f = await first(), r = await t.send({...d.request, role: d.stranger});
        if (r.status >= 500) return bad('retry-crashes', 'another person', `the same key from another person answered ${r.status}`);
        return succeeded(r) && named(r) === f.name ? bad('key-shared-between-people', 'another person', 'another person with the same key got the first person\'s answer') : {got: String(r.status)};
      });
    },

    concurrency: async d => {
      const total = d.together.length * d.times, shown = `${total} requests at the same moment`;
      const expected = `${d.atLeast === d.atMost ? d.atMost : `${d.atLeast} to ${d.atMost}`} succeed`;
      for (let round = 1; round <= d.rounds; round++) {
        const fine = await one(d.rounds > 1 ? `${shown}, round ${round}` : shown, expected, async () => {
          await prepare(d.before);
          const steps = Array.from({length: d.times}, () => d.together).flat();
          const all = await t.together(steps), answers = all.filter(r => r !== undefined), good = answers.filter(succeeded).length;
          const wrongs: string[] = [], bad = (defectClass: string, signature: string, text: string) => { wrongs.push(text); t.fail(defectClass, signature, text); };
          const crash = answers.find(r => r.status >= 500);
          if (crash) bad('race-crashes', 'server error', `${answers.filter(r => r.status >= 500).length} of ${shown} answered ${crash.status}`);
          if (good > d.atMost) bad('race-double-submit', `more than ${d.atMost} succeeded`, `${good} of ${shown} succeeded, allowed ${d.atMost}`);
          // Requests without an answer were not part of the race: too few others leave it undecided.
          else if (!crash && answers.length < total && answers.length <= d.atMost) throw undecided(`only ${answers.length} of ${total} requests got an answer`);
          else if (good < d.atLeast) {
            if (answers.length < total) throw undecided(`${total - answers.length} of ${total} requests got no answer`);
            if (!crash) bad('race-refuses-all', 'nobody succeeded', `${good} of ${shown} succeeded, at least ${d.atLeast} should`);
          }
          t.values.succeeded = good;
          t.values.answers = answers.map(r => ({status: r.status, ok: succeeded(r), body: r.json}));
          all.map((r, i) => ({r, step: steps[i]})).filter(x => x.r && succeeded(x.r)).slice(0, 1).forEach(x => t.keep(x.step, x.r!.json));
          await prepare(d.after);
          for (const k of d.checks) {
            const v = judgeCheck(k, t.values);
            if (v.status === 'blocked') throw undecided(`${k.name}: ${v.detail}`);
            if (v.status === 'failed') bad('race-wrong-result', k.name, `after ${shown}: ${k.means}: ${v.detail}`);
          }
          const statuses = [...new Set(answers.map(r => r.status))].map(x => `${answers.filter(r => r.status === x).length} x ${x}`).join(', ');
          return {got: wrongs.join('; ') || statuses, found: wrongs.length > 0};
        });
        if (fine === false) break; // Seen once is enough; more rounds only change the data further.
      }
    },
  };
  await suites[s.suite as keyof Derived](s.derive as never);
  return {rows, open};
}

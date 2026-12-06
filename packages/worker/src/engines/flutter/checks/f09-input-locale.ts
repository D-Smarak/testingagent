/**
 * Family 9 — input and locale: validation and rendering for edge inputs (letters in numeric fields, Nepali
 * Devanagari digits ०–९, grouping separators, sums).
 * Plants: a price field accepts letters; Nepali digits rejected by a quantity field; a total that mis-sums Nepali
 * digits; a displayed value that differs from the typed one.
 * Decoys: a field the spec declares ASCII-only (OTP) rejecting Nepali digits; a free-text field accepting letters;
 * a grouped amount (`1,25,000` / `रू १,२५०`) that is parsed and summed correctly.
 */
import {parseLooseNumber} from '../explore-missions.ts';
import {routeShape} from '../../../../../contracts/src/finding-rank.ts';
import type {CheckFinding} from '../explore-driver.ts';
import {safeLabel} from '../finding-text.ts';
import {dedupe, finding, type CheckFamily} from './common.ts';

export const INPUT_LOCALE = 'input-locale';

export type FieldKind = 'price' | 'amount' | 'quantity' | 'number' | 'phone' | 'text';
export type InputProbe = {route: string | null; step: number; field: string; kind: FieldKind; input: string; accepted: boolean; displayed?: string; asciiOnly?: boolean};
export type SumProbe = {route: string | null; step: number; label: string; inputs: string[]; displayedTotal: string; tolerance?: number};
export type InputLocaleInput = {probes?: InputProbe[]; sums?: SumProbe[]};

/** D-42: `The price field "Amount" on /checkout`, or by kind only when the label is not plain app chrome. */
const fieldOf = (p: InputProbe) => {
  const safe = safeLabel(p.field);
  return `The ${p.kind} field${safe ? ` "${safe}"` : ''} on ${routeShape(p.route)}`;
};

const NUMERIC: ReadonlySet<FieldKind> = new Set(['price', 'amount', 'quantity', 'number', 'phone']);
const NEPALI_DIGIT = /[०-९]/;
/** Latin letters. Currency words count too: a numeric field must not keep them in its value. */
const LETTER = /[A-Za-z]/;

export function detectInputLocale(input: InputLocaleInput): CheckFinding[] {
  const out: CheckFinding[] = [];
  for (const p of input.probes ?? []) {
    if (!NUMERIC.has(p.kind)) continue;
    if (p.accepted && LETTER.test(p.input)) {
      out.push(finding(INPUT_LOCALE, 'letters-accepted', 'high', `${fieldOf(p)} accepted letters`, p.route, p.step, p.field));
    }
    if (!p.accepted && NEPALI_DIGIT.test(p.input) && !p.asciiOnly && !LETTER.test(p.input)) {
      out.push(finding(INPUT_LOCALE, 'nepali-digits-rejected', 'medium', `${fieldOf(p)} rejected Nepali digits`, p.route, p.step, p.field));
    }
    if (p.accepted && p.displayed !== undefined && !LETTER.test(p.input)) {
      const typed = parseLooseNumber(p.input), shown = parseLooseNumber(p.displayed);
      if (typed !== undefined && shown !== undefined && Math.abs(typed - shown) > 1e-9) {
        out.push(finding(INPUT_LOCALE, 'value-mangled', 'high', `${fieldOf(p)}: typed ${typed}, shown ${shown}`, p.route, p.step, p.field));
      }
    }
  }
  for (const s of input.sums ?? []) {
    const parts = s.inputs.map(parseLooseNumber);
    const total = parseLooseNumber(s.displayedTotal);
    if (parts.some(x => x === undefined) || total === undefined) continue;
    const expected = (parts as number[]).reduce((a, b) => a + b, 0);
    if (Math.abs(expected - total) > (s.tolerance ?? 0.005)) {
      out.push(finding(INPUT_LOCALE, 'mis-summed', 'high', `${safeLabel(s.label) ? `"${safeLabel(s.label)}"` : "A total"} on ${routeShape(s.route)} shows ${total}; the inputs sum to ${Math.round(expected * 100) / 100}${s.inputs.some(i => NEPALI_DIGIT.test(i)) ? ' (Nepali digits in input)' : ''}`, s.route, s.step, s.label));
    }
  }
  return dedupe(out);
}

export const inputLocaleFamily: CheckFamily<InputLocaleInput> = {
  n: 9, family: INPUT_LOCALE, title: 'Input and locale',
  analyze: detectInputLocale,
  // Batch-only: a probe pairs a typed edge input with the form's verdict, which is a short scripted pass, not a step.
  createCheck: () => ({family: INPUT_LOCALE}),
};

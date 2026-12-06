/**
 * Family 7 — error screens and technical text: Flutter's error screen, raw exceptions, placeholder leaks ("null",
 * "undefined", "NaN", "[object Object]", "Instance of '…'", unfilled template slots `{gift}` / `{{name}}` / `${name}`),
 * untranslated localisation keys (`home.title`).
 * Plants: the error screen; "Hello, null"; "{gift} from {sender}"; `FormatException: …`; `home.title` shown as a label.
 * Decoys: prose that uses the word ("Null and void"); a validation hint "Error: enter 6 digits"; domain names,
 * file names, versions and abbreviations (`shop.example.com`, `photo.jpg`, `v1.2.3`, `e.g.`).
 */
import type {CheckFinding} from '../explore-driver.ts';
import {maskUserText} from '../finding-text.ts';
import {dedupe, finding, type CheckFamily} from './common.ts';

export const TECHNICAL_TEXT = 'technical-text';

export type TechnicalTextInput = {route: string | null; step: number; labels: string[]; uiHealth?: {errorScreen?: boolean; rawErrorText?: string[]}};

const PLACEHOLDER_WHOLE = new Set(['null', 'undefined', 'NaN', '[object Object]', 'Infinity', '-Infinity']);
/** Lower-case `null`/`undefined` (programmatic leaks are lower case) or `NaN` in an interpolation position. */
const PLACEHOLDER_IN = /(?:^|[\s:,(=$/]|rs\.?\s?|npr\s?)(?:null|undefined|NaN)(?=$|[\s,.;:)!?/%])|\[object Object\]|\bInstance of '[^']+'/;
/** An interpolation slot the app never filled: `{gift}`, `{{ name }}`, `${amount}` (ICU / mustache / Dart-style templates). */
const TEMPLATE_SLOT = /\$\{\s*[A-Za-z_][\w.]*\s*\}|\{\{\s*[A-Za-z_][\w.]*\s*\}\}|\{[A-Za-z_][\w]*\}/;
const RAW_EXCEPTION = [
  /\b[A-Z][A-Za-z]+(?:Exception|Error)\b\s*(?::|\()/,
  /\btype '[^']+' is not a subtype of type '[^']+'/,
  /\bNull check operator used on a null value\b/,
  /\bUnhandled Exception\b/,
  /#\d+\s+\S+\s+\((?:package|dart):/,
  /\bA RenderFlex overflowed by\b/,
  /\bLateInitializationError\b/,
];
const KEY_RE = /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9_]*)+$/;
const NOT_KEY_TAIL = new Set(['com', 'org', 'net', 'np', 'io', 'app', 'dev', 'in', 'co', 'uk', 'info', 'me', 'jpg', 'jpeg', 'png', 'gif', 'webp', 'pdf', 'mp4', 'mp3', 'txt', 'csv', 'zip', 'apk', 'html', 'json']);

export function isUntranslatedKey(label: string): boolean {
  const l = label.trim();
  if (!KEY_RE.test(l) || l.length > 80) return false;
  const parts = l.split('.');
  if (parts.some(p => p.length < 2)) return false; // e.g. / i.e.
  if (NOT_KEY_TAIL.has(parts[parts.length - 1].toLowerCase())) return false;
  return true;
}

export function detectTechnicalText(input: TechnicalTextInput): CheckFinding[] {
  const {route, step} = input;
  const out: CheckFinding[] = [];
  if (input.uiHealth?.errorScreen) out.push(finding(TECHNICAL_TEXT, 'error-screen', 'critical', 'Flutter error screen is shown', route, step));
  // D-42: quoted screen text is masked (handles, hashtags, quoted strings, long numbers) before it reaches a title.
  for (const raw of input.uiHealth?.rawErrorText ?? []) {
    const m = maskUserText(raw).slice(0, 80);
    out.push(finding(TECHNICAL_TEXT, 'raw-exception', 'high', `Raw exception text on screen: "${m}"`, route, step, m));
  }
  for (const raw of input.labels) {
    const l = raw.trim();
    if (!l) continue;
    if (PLACEHOLDER_WHOLE.has(l) || PLACEHOLDER_IN.test(l) || TEMPLATE_SLOT.test(l)) {
      const m = maskUserText(l).slice(0, 80);
      out.push(finding(TECHNICAL_TEXT, 'placeholder-leak', 'high', `Placeholder value leaked into the UI: "${m}"`, route, step, m));
      continue;
    }
    if (RAW_EXCEPTION.some(re => re.test(l))) {
      const m = maskUserText(l).slice(0, 80);
      out.push(finding(TECHNICAL_TEXT, 'raw-exception', 'high', `Raw exception text on screen: "${m}"`, route, step, m));
      continue;
    }
    if (isUntranslatedKey(l)) out.push(finding(TECHNICAL_TEXT, 'untranslated-key', 'medium', `Untranslated localisation key shown: "${l}"`, route, step, l));
  }
  return dedupe(out);
}

export const technicalTextFamily: CheckFamily<TechnicalTextInput> = {
  n: 7, family: TECHNICAL_TEXT, title: 'Error screens and technical text',
  analyze: detectTechnicalText,
  createCheck: () => {
    const seen = new Set<string>();
    return {
      family: TECHNICAL_TEXT,
      onObservation(obs, step) {
        const found = detectTechnicalText({route: obs.route, step, labels: obs.labels, uiHealth: obs.uiHealth}).filter(f => !seen.has(f.signature));
        for (const f of found) seen.add(f.signature);
        return found;
      },
    };
  },
};

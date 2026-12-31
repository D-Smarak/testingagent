/** Pure `{{secret:NAME}}` placeholder handling (no runtime imports: also used inside the isolated web child). */
export type SecretEntry = {name: string; kind: string; value: string};
const PLACEHOLDER = /\{\{secret:([A-Za-z0-9 _.-]{1,60})\}\}/g;

export const hasSecretPlaceholder = (text: string) => new RegExp(PLACEHOLDER.source).test(text);
/** True when the text is nothing but placeholders (and whitespace): the only thing a password field may receive. */
export const onlySecretPlaceholders = (text: string) => hasSecretPlaceholder(text) && text.replace(PLACEHOLDER, '').trim() === '';

export function substituteSecretPlaceholders(text: string, byName: Map<string, SecretEntry>): {text: string; used: string[]; unknown: string[]; kinds: string[]} {
  const used: string[] = [], unknown: string[] = [], kinds: string[] = [];
  const out = text.replace(PLACEHOLDER, (_m, name: string) => {
    const entry = byName.get(name.toLowerCase());
    if (!entry) {
      unknown.push(name);
      return '';
    }
    used.push(entry.name);
    kinds.push(entry.kind);
    return entry.value;
  });
  return {text: out, used, unknown, kinds};
}

/** Prompt block listing names and kinds only. */
export function secretsPromptBlock(list: {name: string; kind: string}[]): string {
  if (!list.length) return '';
  return `Secrets available (values are hidden from you; type one by writing the placeholder {{secret:NAME}} as the input text, e.g. to sign in when the goal needs it): ${list.map(s => `{{secret:${s.name}}} (${s.kind})`).join(', ')}\n`;
}

/**
 * `{{invalid:password}}` / `{{invalid:email}}`: deliberately wrong, obviously fake test input for negative tests. Unlike
 * `{{secret:NAME}}` these are not secrets, so a password field may receive them. A fresh value is generated per use.
 */
const INVALID = /\{\{invalid:(password|email)\}\}/gi;
const rand12 = () => [...globalThis.crypto.getRandomValues(new Uint8Array(12))].map(b => (b % 36).toString(36)).join('');
export const hasInvalidPlaceholder = (text: string) => new RegExp(INVALID.source, 'i').test(text);
/** True when the text is nothing but secret and/or invalid placeholders (at least one), the only input a password field accepts. */
export const onlyPlaceholders = (text: string) => (hasSecretPlaceholder(text) || hasInvalidPlaceholder(text)) && text.replace(PLACEHOLDER, '').replace(INVALID, '').trim() === '';
export function substituteInvalidPlaceholders(text: string): {text: string; generated: {name: string; value: string}[]} {
  const generated: {name: string; value: string}[] = [];
  const out = text.replace(INVALID, (_m, kind: string) => {
    const k = kind.toLowerCase();
    const value = k === 'email' ? `ta-invalid-${rand12()}@example.invalid` : `TA-invalid-${rand12()}`;
    generated.push({name: `invalid ${k}`, value});
    return value;
  });
  return {text: out, generated};
}
/** Trace-safe form: `{{invalid:password}}` becomes `[invalid password]`. */
export const describeInvalidPlaceholders = (text: string) => text.replace(INVALID, (_m, kind: string) => `[invalid ${kind.toLowerCase()}]`);

/**
 * `{{test:email}}` / `{{test:phone}}`: valid, harmless contact data. Model answers are redacted, so a model cannot write
 * either one itself. The address is on an RFC 2606 domain; the number is from the range reserved for fiction (555-0100 to
 * 555-0199), so neither reaches a person. A target that accepts only its own country's numbers sets `explorer.testPhone`.
 */
export const DEFAULT_TEST_PHONE = '+12025550123';
const TEST_EMAIL = /\{\{test:email\}\}/gi, TEST_PHONE = /\{\{test:phone\}\}/gi;
export const substituteTestPlaceholders = (text: string, phone = DEFAULT_TEST_PHONE) => text.replace(TEST_EMAIL, 'qa.tester@example.com').replace(TEST_PHONE, () => phone);
export const describeTestPlaceholders = (text: string) => text.replace(TEST_EMAIL, '[test email]').replace(TEST_PHONE, '[test phone]');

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

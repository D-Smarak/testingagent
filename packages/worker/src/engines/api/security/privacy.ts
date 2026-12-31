import {resolveAccounts} from '../../../shared/credentials.ts';
import {initialLiveOperations, tokens, tryRequest} from '../common.ts';
import {SeedBag, extractCatalogOperations, harvestSeedsFromResponse, isDestructiveOperation, substitutePathParams} from '../coverage.ts';
import {noSession, patient, probeAt, succeeded, type Setup, type SuiteResult} from './context.ts';

const PERSONAL_KEY = /^(e?mail(_?address)?|phone(_?number)?|mobile(_?number)?|date_?of_?birth|dob|birth_?date|home_?address|street(_?address)?|national_?id(_?number)?|citizenship_?(no|number)|pan_?number|passport_?number|ip_?address)$/i;
const SECRET_KEY = /(^|_)(password|passwd|password_hash|hashed_password|secret|private_key|api_key|otp|otp_code|pin|pin_hash|totp_secret|recovery_code|reset_token|refresh_token)$/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const SECRET_VALUE = /\$argon2(id|i|d)\$|\$2[aby]\$\d\d\$|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}/;
/** A value somebody already covered, such as `a***@example.com`, gives nothing away. */
const covered = (v: string) => /[*•]{2,}|x{4,}/i.test(v);

export type Found = {field: string; kind: 'personal' | 'secret'};
/** Personal data and secrets in an answer, by the path of the field without list positions. Values never leave this function. */
export function sensitiveFields(json: unknown, field = '', out = new Map<string, Found>()): Found[] {
  if (Array.isArray(json)) for (const v of json) sensitiveFields(v, field, out);
  else if (json && typeof json === 'object') for (const [k, v] of Object.entries(json)) {
    const at = field ? `${field}.${k}` : k;
    if ((typeof v === 'string' || typeof v === 'number') && String(v).length > 2 && !covered(String(v))) {
      const text = String(v);
      if (SECRET_KEY.test(k) || SECRET_VALUE.test(text)) out.set(at, {field: at, kind: 'secret'});
      else if (PERSONAL_KEY.test(k) || EMAIL.test(text)) out.set(at, {field: at, kind: 'personal'});
    } else sensitiveFields(v, at, out);
  }
  return [...out.values()];
}
/** Fields in which one of these email addresses stands. */
export function fieldsWith(json: unknown, emails: string[], field = '', out = new Set<string>()): string[] {
  if (Array.isArray(json)) for (const v of json) fieldsWith(v, emails, field, out);
  else if (json && typeof json === 'object') for (const [k, v] of Object.entries(json)) fieldsWith(v, emails, field ? `${field}.${k}` : k, out);
  else if (typeof json === 'string' && emails.some(e => json.toLowerCase().includes(e))) out.add(field);
  return [...out];
}

/** Reads everything a visitor and the declared accounts can read, and looks for what they should not see. */
export async function privacySuite(s: Setup): Promise<SuiteResult> {
  const {privacy} = s.security, {spec} = await initialLiveOperations(s.client, s.target.schemaPath, {undeclaredSecurity: s.target.undeclaredSecurity});
  const ops = extractCatalogOperations(spec, {undeclaredSecurity: s.target.undeclaredSecurity}).filter(o => o.method === 'GET' && !isDestructiveOperation(o.method, o.fullPath));
  const {tokens: sessions, missing} = await tokens(s.job, s.client, privacy.roles);
  const {found: people} = await resolveAccounts(s.job, Object.keys(s.env.config.accounts ?? {}));
  const meant = (list: {path: string; field: string}[], path: string, field: string) => list.some(i => i.path === path && i.field === field);
  const rows: Record<string, unknown>[] = [], noAnswer: string[] = [], calm = patient(s);
  let read = 0;
  for (const role of [undefined, ...privacy.roles.filter(r => sessions[r])]) {
    const seeds = new SeedBag(), others = Object.entries(people).filter(([r]) => r !== role).map(([, a]) => a.email?.toLowerCase()).filter((e): e is string => !!e && e !== people[role ?? '']?.email?.toLowerCase());
    // Lists first: their ids open the pages of single records.
    for (const op of [...ops].sort((a, b) => a.params.length - b.params.length)) {
      if (!role && !op.public) continue;
      const {fullUrlPath} = substitutePathParams(op, seeds, false);
      const r = await calm.ask('GET', fullUrlPath, {token: role && sessions[role], identity: role ?? 'visitor'});
      const at = `GET ${op.fullPath}`;
      if (!succeeded(r.status) || r.json === undefined) { if (!succeeded(r.status)) noAnswer.push(`${role ?? 'visitor'} ${at} ${r.status}`); continue; }
      read++;
      harvestSeedsFromResponse(op.fullPath, r.json, seeds);
      const fields = sensitiveFields(r.json);
      const secrets = fields.filter(f => f.kind === 'secret' && !meant(privacy.ownSecrets, op.fullPath, f.field)).map(f => f.field);
      const personal = (role ? fieldsWith(r.json, others) : fields.filter(f => f.kind === 'personal').map(f => f.field)).filter(f => !meant(privacy.intended, op.fullPath, f));
      const judge = (cls: string, list: string[], severity: 'P1' | 'P2', title: string) =>
        list.length ? s.fail(probeAt(at, cls), severity, `${role ?? 'visitor'}: ${list.join(', ')}`.slice(0, 500), `${title}: ${list.join(', ')}`) : s.pass(probeAt(at, cls));
      judge('secret-in-answer', secrets, 'P1', `The answer to ${role ?? 'a visitor'} carries a secret`);
      judge('personal-data-exposed', personal, 'P2', role ? `${role} sees the email address of somebody else` : 'Everybody can read personal data');
      const cache = r.headers['cache-control'] ?? '', shared = /\bpublic\b|s-maxage=[1-9]/i.test(cache);
      if (role && !op.public) shared ? s.fail(probeAt(at, 'private-answer-cacheable'), 'P2', cache, 'A shared cache may keep this private answer and hand it to others') : s.pass(probeAt(at, 'private-answer-cacheable'));
      if (secrets.length || personal.length || shared) rows.push({role: role ?? 'visitor', operation: at, secrets, personal, cache});
    }
  }
  if (!read) return {report: {noAnswer}, summary: '', blocked: 'No read gave an answer to look at'};
  return {report: {reads: read, unanswered: calm.state.unanswered, found: rows, noAnswer, missingAccounts: missing, intended: privacy.intended, ownSecrets: privacy.ownSecrets}, summary: `Personal data: ${read} answers read, ${noAnswer.length} without content`, blocked: noSession(s, privacy.roles, sessions, ops) ?? calm.gap()};
}

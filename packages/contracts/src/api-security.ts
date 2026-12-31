import {z} from 'zod';
import {actionSchema} from './scenario-steps.ts';

/**
 * What the `api-security` engine needs to know about one API target. Everything it can find out by itself (the
 * operations, who may call them, the sign-in) comes from the schema and the auth recipe; this declares the rest.
 */
export const SECURITY_SUITES = ['authentication-session', 'penetration', 'sensitive-data', 'rate-limit-abuse', 'file-upload'] as const;
export type SecuritySuite = (typeof SECURITY_SUITES)[number];

/** Every defect class a suite can report. A class belongs to one suite only, so no check counts for two test types. */
export const SECURITY_CLASSES: Record<SecuritySuite, string[]> = {
  'authentication-session': ['session-*', 'refresh-token-*', 'forged-token-accepted', 'token-in-address-accepted'],
  penetration: ['reflected-script', 'stored-script', 'sql-injection', 'template-injection', 'path-traversal', 'open-redirect', 'forged-request-accepted'],
  'sensitive-data': ['personal-data-exposed', 'secret-in-answer', 'private-answer-cacheable'],
  'rate-limit-abuse': ['no-login-rate-limit', 'user-enumeration', 'no-rate-limit', 'rate-limit-bypass'],
  'file-upload': ['dangerous-file-accepted', 'file-content-not-checked', 'oversized-file-accepted', 'private-file-exposed', 'photo-details-kept'],
};

const path = z.string().startsWith('/').max(600);
const role = z.string().min(1).max(40);
const field = z.string().regex(/^[A-Za-z0-9_.-]{1,120}$/);
const request = {method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']).default('POST'), path, body: z.record(z.string(), z.unknown()).optional()};
const headers = z.record(z.string(), z.string()).optional(), keep = z.record(z.string().regex(/^\w{1,40}$/), field).default({});
/** One request around a stored text. Without `role` it is a visitor's. */
const storedStep = z.strictObject({...request, method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('POST'), role: role.optional(), headers, keep});

export const apiSecuritySchema = z.strictObject({
  session: z.strictObject({
    /** The account whose sessions are opened and ended here. Every check signs in anew. */
    role: role.default('userA'),
    /** A read that only a signed-in person may do. */
    probe: path,
    /** Signs this session out. `{{refresh}}` becomes the refresh token. */
    signOut: z.strictObject(request),
    /** Swaps the refresh token for a new one; `tokenField` is where the sign-in and this answer carry it. */
    refresh: z.strictObject({...request, tokenField: field, accessField: field}).optional(),
    /** Signs every session of the account out. */
    signOutEverywhere: z.strictObject(request).optional(),
  }).optional(),
  penetration: z.strictObject({
    /** Pages of the server that show an address value; `{{payload}}` stands for it. */
    pages: z.array(path.refine(p => p.includes('{{payload}}'), 'A page needs {{payload}}')).max(30).default([]),
    /**
     * Text that one person writes and another reads. `store` keeps `{{payload}}`; `page` (in the browser, as `viewer`) shows it, after the
     * actions of `do` if it needs any. `before` and `after` are what else must happen, for example publishing; their `keep` names values of the answer.
     */
    stored: z.array(z.strictObject({name: z.string().min(1).max(80), role: role.optional(), before: z.array(storedStep).max(6).default([]), store: z.strictObject({...request, headers, keep}),
      after: z.array(storedStep).max(6).default([]), viewer: role.optional(), page: path, do: z.array(actionSchema).max(10).default([])})).max(20).default([]),
    /** Query and path values are tried on every GET of the schema except these. */
    excludePathRegex: z.string().max(400).optional(),
    /** The accounts that ask. An operation that refuses one of them (401, 403) is asked again as the next. */
    roles: z.array(role).min(1).max(8).default(['userA', 'admin']),
  }).prefault({}),
  privacy: z.strictObject({
    /** Personal fields that are meant to be public, each with the reason. `field` is its path without list positions. */
    intended: z.array(z.strictObject({path, field, reason: z.string().min(5).max(300)})).max(50).default([]),
    /** The accounts whose answers are read too, besides those of a visitor. */
    roles: z.array(role).max(6).default(['userA']),
    /** Codes and tokens an account is meant to get in an answer, each with the reason. */
    ownSecrets: z.array(z.strictObject({path, field, reason: z.string().min(5).max(300)})).max(50).default([]),
  }).prefault({}),
  /** Requests that somebody could repeat to guess a code or to flood a person. `{{n}}` differs in every attempt. */
  limits: z.array(z.strictObject({name: z.string().min(1).max(80), role: role.optional(), ...request,
    /** So many tries are made; the limit must stop them before the last one. */
    attempts: z.number().int().min(3).max(60),
    /** Statuses and error codes that mean "stopped"; 429 always does. */
    stoppedBy: z.array(z.string().min(3).max(80)).max(10).default([]),
    /** Headers the app's own page sends, such as `origin`. Without them a request can be refused before anything is guessed. */
    headers: z.record(z.string(), z.string().max(300)).optional(),
    /** Statuses and error codes of an ordinary wrong guess. A try that answers anything else never reached the guessing. */
    reachedBy: z.array(z.string().min(3).max(80)).max(10).default([]),
    /** Why this copy believes a made-up sender address although the real app does not: that check is then left out. */
    senderTrusted: z.string().min(10).max(300).optional(),
    severity: z.enum(['P1', 'P2', 'P3']).default('P2')})).max(30).default([]),
  uploads: z.array(z.strictObject({
    name: z.string().min(1).max(80), role, path, method: z.enum(['POST', 'PUT']).default('POST'),
    /** The form field of the file. Without it the file is the whole body. */
    field: z.string().min(1).max(60).optional(),
    fields: z.record(z.string(), z.string().max(300)).default({}),
    /** The harmless file that must work first. */
    accepts: z.enum(['png', 'jpeg', 'pdf']).default('png'),
    /** Where the answer names the stored file: a field with its address, or `{id}` of `idField` in `view`. */
    urlField: field.optional(), idField: field.optional(), view: path.optional(),
    /** Some apps answer `view` with a short-lived address of the file: the field it stands in. */
    linkField: field.optional(),
    /** A private file: a visitor and `stranger` must not get it. */
    private: z.strictObject({stranger: role}).optional(),
    maxBytes: z.number().int().min(1).max(20 * 2 ** 20).optional(),
  }).refine(u => u.urlField ? !u.view : !!u.view, 'Name either urlField or view')).max(20).default([]),
}).superRefine((s, ctx) => {
  if (s.penetration.excludePathRegex) try { new RegExp(s.penetration.excludePathRegex); } catch { ctx.addIssue({code: 'custom', path: ['penetration', 'excludePathRegex'], message: 'Not a regular expression'}); }
});
export type ApiSecurity = z.infer<typeof apiSecuritySchema>;

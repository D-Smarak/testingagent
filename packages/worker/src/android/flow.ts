import fs from 'node:fs';
import path from 'node:path';
import {parseAllDocuments, visit} from 'yaml';
import {assertAllowlistedPackage, fillModuleParams, includeSpecSchema, PERMISSION_GROUPS, secretRef} from '../../../contracts/src/index.ts';

type Selector = string | {text?: string; id?: string; className?: string; intent?: string};
export type FlowStep =
  | {launchApp: {clearState?: boolean; permissions?: Record<string, 'allow' | 'deny'>}}
  | {inputText: string; into?: Selector}
  /** M9 flow v2: a `{{secret:<role>.<field>}}` placeholder; the value is resolved by the credential broker at run time. */
  | {inputSecret: {role: string; field: string}; into?: Selector}
  | {tapOn: Selector}
  | {assertVisible: Selector; soft?: true}
  | {assertNotVisible: Selector; soft?: true}
  | {aiAction: string}
  | {openRoute: string}
  | {waitForAnimationToEnd: {timeout: number}}
  | {scroll: 'DOWN' | 'UP'}
  | {pressKey: 'BACK' | 'ENTER' | 'TAB'}
  | {hideKeyboard: true}
  | {assertKeyboard: 'visible' | 'hidden'}
  | {openLink: string};

type FlowPolicy = {
  clearState?: boolean;
  flowRoot?: string;
  links?: {schemes: string[]; hosts: string[]};
};

const invalid = () => { throw Error('Maestro flow contains an unapproved or malformed operation'); };
const map = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : invalid();
const literal = (value: unknown): string => {
  if (typeof value !== 'string' || !value.length || value.length > 500 || value.includes('${') || /[\x00-\x1f\x7f]/.test(value)) return invalid();
  return value;
};
const only = (value: Record<string, unknown>, keys: string[]) => {
  if (Object.keys(value).some(key => !keys.includes(key))) invalid();
};
const selector = (value: unknown): Selector => {
  if (typeof value === 'string') return literal(value);
  const parsed = map(value);
  only(parsed, ['text', 'id', 'className', 'intent']);
  if (!Object.keys(parsed).length) return invalid();
  return Object.fromEntries(Object.entries(parsed).map(([key, item]) => [key, literal(item)]));
};

/** Compile reviewed Maestro YAML into literal, package-scoped steps. No script, hooks or interpolation. */
export function compileFlow(raw: string, pkg: string, policy: FlowPolicy = {}, source?: string): FlowStep[] {
  assertAllowlistedPackage(pkg);
  const root = policy.flowRoot && fs.realpathSync(policy.flowRoot);
  const files = new Set(source ? [fs.realpathSync(source)] : []);
  const steps: FlowStep[] = [];
  const append = (step: FlowStep) => {
    if (steps.length >= 80) invalid();
    steps.push(step);
  };
  function document(text: string, file: string | undefined, depth: number) {
    if (text.length > 128_000 || depth > 6) invalid();
    const docs = parseAllDocuments(text, {version: '1.2', schema: 'core', strict: true, uniqueKeys: true});
    if (docs.length !== 2 || docs.some(doc => doc.errors.length || doc.warnings.length)) invalid();
    for (const doc of docs) visit(doc, {Alias: () => invalid()});
    const header = map(docs[0].toJS({maxAliasCount: 0}));
    only(header, ['appId', 'name', 'tags']);
    if (header.appId !== pkg) throw Error('Maestro flow package mismatch');
    commands(docs[1].toJS({maxAliasCount: 0}), file, depth);
  }
  function commands(list: unknown, file: string | undefined, depth: number) {
    if (!Array.isArray(list) || !list.length || depth > 6) return invalid();
    for (const entry of list) {
      const pairs = typeof entry === 'string' ? [[entry, undefined]] : Object.entries(map(entry));
      if (pairs.length !== 1) invalid();
      const [key, value] = pairs[0];
      switch (key) {
        case 'launchApp': {
          const options = value === undefined ? {} : map(value);
          only(options, ['appId', 'clearState', 'permissions']);
          if (options.appId !== undefined && options.appId !== pkg) invalid();
          if (options.clearState !== undefined && typeof options.clearState !== 'boolean') invalid();
          if (options.clearState === true && !policy.clearState) throw Error('Maestro clearState is disabled by environment policy');
          // Maestro permission names map onto an exact runtime-permission list; `all` is refused (it would need the app's declared set).
          const permissions = options.permissions === undefined ? undefined : map(options.permissions);
          if (permissions && (!Object.keys(permissions).length || Object.entries(permissions).some(([name, state]) =>
            !Object.hasOwn(PERMISSION_GROUPS, name) || (state !== 'allow' && state !== 'deny')))) invalid();
          append({launchApp: {clearState: options.clearState === true, ...(permissions ? {permissions: permissions as Record<string, 'allow' | 'deny'>} : {})}});
          break;
        }
        case 'inputText':
        case 'typeInto': {
          // Literal text only (the M1 contract: `inputText` takes a string, never an object). adb-safe ASCII is typed through
          // the device; anything else through the in-app Unicode bridge. v2 `typeInto: {text, into}` focuses a target
          // first. A whole-value `{{secret:<role>.<field>}}` becomes an inputSecret step; any other `{{` is refused.
          if (key === 'inputText' && typeof value !== 'string') return invalid();
          const spec = key === 'inputText' ? {text: value} : map(value);
          only(spec, ['text', 'into']);
          const text = literal(spec.text);
          const into = spec.into === undefined ? undefined : selector(spec.into);
          if (key === 'typeInto' && !into) invalid();
          const secret = secretRef(text);
          if (/\{\{/.test(text) && !secret) invalid();
          append(secret ? {inputSecret: secret, ...(into ? {into} : {})} : {inputText: text, ...(into ? {into} : {})});
          break;
        }
        case 'tapOn': append({tapOn: selector(value)}); break;
        case 'assertVisible':
        case 'assertNotVisible': {
          // v2: `{text|id|intent, soft: true}` records a failed assertion without aborting the flow.
          const soft = value && typeof value === 'object' && (value as any).soft === true;
          const sel = soft ? (({soft: _s, ...rest}) => rest)(value as any) : value;
          if (soft && Object.keys(sel).length === 0) invalid();
          append(key === 'assertVisible' ? {assertVisible: selector(sel), ...(soft ? {soft: true as const} : {})} : {assertNotVisible: selector(sel), ...(soft ? {soft: true as const} : {})});
          break;
        }
        case 'softAssert': {
          const inner = map(value);
          const pair = Object.entries(inner);
          if (pair.length !== 1 || !['assertVisible', 'assertNotVisible'].includes(pair[0][0])) invalid();
          append(pair[0][0] === 'assertVisible' ? {assertVisible: selector(pair[0][1]), soft: true} : {assertNotVisible: selector(pair[0][1]), soft: true});
          break;
        }
        case 'aiAction': {
          const goal = literal(value);
          if (goal.length < 4 || goal.length > 300) invalid();
          append({aiAction: goal});
          break;
        }
        case 'openRoute': {
          const route = literal(value);
          if (!/^\/[A-Za-z0-9_./:-]{0,239}$/.test(route)) invalid();
          append({openRoute: route});
          break;
        }
        case 'waitForAnimationToEnd': {
          const spec = value === undefined ? {} : map(value);
          only(spec, ['timeout']);
          const timeout = spec.timeout === undefined ? 3000 : Number(spec.timeout);
          if (!Number.isInteger(timeout) || timeout < 100 || timeout > 10_000) invalid();
          append({waitForAnimationToEnd: {timeout}});
          break;
        }
        case 'include': {
          // v2 reusable modules: `*.module.yaml` holds ONE document (a command list); params fill {{name}} placeholders.
          const spec = includeSpecSchema.safeParse(value);
          if (!spec.success || !root || !file) return invalid();
          const {file: relative, params} = typeof spec.data === 'string' ? {file: spec.data, params: {}} : spec.data;
          const child = fs.realpathSync(path.resolve(path.dirname(file), relative));
          if (!child.startsWith(root + path.sep) || files.has(child) || !fs.statSync(child).isFile()) return invalid();
          let text: string;
          try {
            text = fillModuleParams(fs.readFileSync(child, 'utf8'), params);
          } catch {
            return invalid();
          }
          if (text.length > 64_000) invalid();
          const docs = parseAllDocuments(text, {version: '1.2', schema: 'core', strict: true, uniqueKeys: true});
          if (docs.length !== 1 || docs.some(doc => doc.errors.length || doc.warnings.length)) invalid();
          for (const doc of docs) visit(doc, {Alias: () => invalid()});
          files.add(child);
          commands(docs[0].toJS({maxAliasCount: 0}), child, depth + 1);
          files.delete(child);
          break;
        }
        case 'scroll':
          if (value !== undefined && value !== 'UP' && value !== 'DOWN') invalid();
          append({scroll: value === 'UP' ? 'UP' : 'DOWN'});
          break;
        case 'back':
        case 'hideKeyboard':
          if (value !== undefined) invalid();
          append(key === 'back' ? {pressKey: 'BACK'} : {hideKeyboard: true});
          break;
        case 'pressKey':
          if (value === 'HIDE_KEYBOARD') { append({hideKeyboard: true}); break; }
          if (value !== 'BACK' && value !== 'ENTER' && value !== 'TAB') return invalid();
          append({pressKey: value});
          break;
        case 'assertKeyboard':
          if (value !== 'visible' && value !== 'hidden') return invalid();
          append({assertKeyboard: value});
          break;
        case 'openLink': {
          const url = new URL(literal(value));
          const scheme = url.protocol.slice(0, -1);
          if (!policy.links?.schemes.includes(scheme) || url.username || url.password || url.search || url.hash ||
              !/^[a-z0-9:/._-]+$/i.test(url.href) ||
              (url.hostname && !policy.links.hosts.includes(url.hostname))) invalid();
          append({openLink: url.href});
          break;
        }
        case 'runFlow': {
          const spec = typeof value === 'string' ? {file: value} : map(value);
          only(spec, ['file', 'commands']);
          if (spec.commands !== undefined && spec.file === undefined) {
            commands(spec.commands, file, depth + 1);
            break;
          }
          if (!root || !file || spec.commands !== undefined) return invalid();
          const relative = literal(spec.file);
          if (!/^[A-Za-z0-9_/-]+(?:\.[A-Za-z0-9_-]+)*\.ya?ml$/.test(relative) || path.isAbsolute(relative)) return invalid();
          const child = fs.realpathSync(path.resolve(path.dirname(file), relative));
          if (!child.startsWith(root + path.sep) || files.has(child) || !fs.statSync(child).isFile()) return invalid();
          files.add(child);
          document(fs.readFileSync(child, 'utf8'), child, depth + 1);
          files.delete(child);
          break;
        }
        default: invalid();
      }
    }
  }
  document(raw, source, 0);
  return steps;
}

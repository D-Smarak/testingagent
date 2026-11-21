import fs from 'node:fs';
import path from 'node:path';
import {parseAllDocuments, visit} from 'yaml';
import {assertAllowlistedPackage} from '../../../contracts/src/index.ts';

type Selector = string | {text?: string; id?: string; className?: string};
export type FlowStep =
  | {launchApp: {clearState?: boolean}}
  | {tapOn: Selector}
  | {assertVisible: Selector}
  | {assertNotVisible: Selector}
  | {inputText: string}
  | {inputSecret: {role: string; field: 'email' | 'password' | 'username'}}
  | {eraseText: number}
  | {wait: number}
  | {scroll: 'DOWN' | 'UP'}
  | {swipe: 'UP' | 'DOWN' | 'LEFT' | 'RIGHT'}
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
  only(parsed, ['text', 'id', 'className']);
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
          only(options, ['appId', 'clearState']);
          if (options.appId !== undefined && options.appId !== pkg) invalid();
          if (options.clearState !== undefined && typeof options.clearState !== 'boolean') invalid();
          if (options.clearState === true && !policy.clearState) throw Error('Maestro clearState is disabled by environment policy');
          append({launchApp: {clearState: options.clearState === true}});
          break;
        }
        case 'tapOn': append({tapOn: selector(value)}); break;
        case 'assertVisible': append({assertVisible: selector(value)}); break;
        case 'assertNotVisible': append({assertNotVisible: selector(value)}); break;
        case 'inputText': append({inputText: literal(value)}); break;
        case 'inputSecret': {
          const spec = map(value);
          only(spec, ['role', 'field']);
          const role = literal(spec.role);
          const field = spec.field;
          if (!/^[A-Za-z0-9_-]{1,40}$/.test(role) || (field !== 'email' && field !== 'password' && field !== 'username')) invalid();
          append({inputSecret: {role, field: field as 'email' | 'password' | 'username'}});
          break;
        }
        case 'eraseText': {
          const count = value === undefined ? 32 : Number(value);
          if (!Number.isInteger(count) || count < 1 || count > 120) invalid();
          append({eraseText: count});
          break;
        }
        case 'wait': {
          const ms = Number(value);
          if (!Number.isInteger(ms) || ms < 100 || ms > 15000) invalid();
          append({wait: ms});
          break;
        }
        case 'scroll':
          if (value !== undefined && value !== 'UP' && value !== 'DOWN') invalid();
          append({scroll: value === 'UP' ? 'UP' : 'DOWN'});
          break;
        case 'swipe':
          if (value !== 'UP' && value !== 'DOWN' && value !== 'LEFT' && value !== 'RIGHT') invalid();
          append({swipe: value as 'UP' | 'DOWN' | 'LEFT' | 'RIGHT'});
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

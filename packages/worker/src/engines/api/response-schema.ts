import {Ajv2020} from 'ajv/dist/2020.js';
import {resolveRef} from './openapi-ref.ts';

type Declared = {schema: any} | undefined;
/** The JSON schema an operation declares for this status: the exact one, then `2XX`. `default` describes errors, so it does not count. */
export function declaredAnswer(operation: any, spec: any, status: number): Declared {
  const answers = operation?.responses, found = answers?.[status] ?? answers?.[`${String(status)[0]}XX`];
  const response = found?.$ref ? resolveRef(found.$ref, spec) : found;
  const type = Object.keys(response?.content ?? {}).find(t => /^application\/(?:[\w.-]+\+)?json\b/i.test(t));
  const schema = type && response.content[type]?.schema;
  return schema && typeof schema === 'object' && Object.keys(schema).length ? {schema} : undefined;
}

/** OpenAPI 3.0 says `nullable` and boolean `exclusiveMinimum`; JSON Schema says it in other words. */
function modern(node: any): any {
  if (Array.isArray(node)) return node.map(modern);
  if (!node || typeof node !== 'object') return node;
  const {nullable, ...rest} = node, out: any = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, ['enum', 'const', 'default', 'example', 'examples'].includes(k) ? v : modern(v)]));
  for (const [limit, plain] of [['exclusiveMinimum', 'minimum'], ['exclusiveMaximum', 'maximum']]) if (typeof out[limit] === 'boolean') {
    if (out[limit] && out[plain] !== undefined) { out[limit] = out[plain]; delete out[plain]; } else delete out[limit];
  }
  return nullable === true ? {anyOf: [out, {type: 'null'}]} : out;
}

export type BodyVerdict = {status: 'passed'} | {status: 'unknown'; reason: string} | {status: 'failed'; at: string; text: string};
/** Compares answers with the schemas of one OpenAPI document. */
export function answerChecker(spec: any) {
  const ajv = new Ajv2020({strict: false, validateFormats: false, allErrors: false, logger: false});
  const components = modern(spec?.components ?? {}), compiled = new Map<any, ReturnType<typeof ajv.compile> | string>();
  return (operation: any, answer: {status: number; json: unknown; text: string}): BodyVerdict => {
    const declared = declaredAnswer(operation, spec, answer.status);
    if (!declared) return {status: 'unknown', reason: 'no JSON answer is declared'};
    if (answer.json === undefined) return {status: 'failed', at: 'body', text: answer.text.trim() ? 'the answer is not JSON' : 'the answer is empty'};
    let check = compiled.get(declared.schema);
    if (check === undefined) {
      try { check = ajv.compile({...modern(declared.schema), components}); } catch (e) { check = `the schema cannot be used: ${(e as Error).message}`.slice(0, 200); }
      compiled.set(declared.schema, check);
    }
    if (typeof check === 'string') return {status: 'unknown', reason: check};
    if (check(answer.json)) return {status: 'passed'};
    const e = check.errors![0], extra = e.params as Record<string, unknown>;
    // The place without list numbers: the same mistake in every record is one finding.
    const at = [...e.instancePath.split('/').slice(1).filter(p => !/^\d+$/.test(p)), ...[extra.missingProperty ?? extra.additionalProperty ?? []].flat()].join('.') || 'body';
    return {status: 'failed', at, text: `${at} ${e.message ?? 'does not fit'}`};
  };
}

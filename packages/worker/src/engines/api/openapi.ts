import YAML from 'yaml';

export type Operation = {method: string; path: string; operationId?: string; tags: string[]; public: boolean; securityDeclared: boolean; params: string[]};
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

export function parseSpec(text: string): any {
  const t = text.trimStart();
  return t.startsWith('{') ? JSON.parse(t) : YAML.parse(text, {maxAliasCount: 1000});
}

/** Operations of an OpenAPI document. `public` = security explicitly allows anonymous ({} entry or empty list). */
export function operations(spec: any, opts: {undeclaredSecurity?: 'public' | 'protected'} = {}): Operation[] {
  const global = spec.security;
  const out: Operation[] = [];
  for (const [p, item] of Object.entries<any>(spec.paths ?? {}))
    for (const m of METHODS) {
      const op = item?.[m];
      if (!op) continue;
      const declared = Array.isArray(op.security) || Array.isArray(global);
      const security = op.security ?? global ?? [];
      const isPublic = declared ? !security.length || security.some((s: any) => !Object.keys(s).length) : (opts.undeclaredSecurity ?? 'public') === 'public';
      out.push({method: m.toUpperCase(), path: p, operationId: op.operationId, tags: op.tags ?? [], public: isPublic, securityDeclared: declared, params: [...p.matchAll(/\{([^}]+)\}/g)].map(x => x[1])});
    }
  return out;
}

/** Normalize a path for comparison: params → {}, trailing slash kept, double slashes collapsed. */
export const norm = (p: string) => p.replace(/\?.*$/, '').replace(/\$\{[^}]+\}|<[^>]+>|\{[^}]+\}|:[A-Za-z_]+/g, '{}').replace(/\/+/g, '/');

/** Does a client path (template) correspond to a schema path template? Trailing-slash differences are tolerated. */
export function matches(clientPath: string, schemaPath: string) {
  const a = norm(clientPath).replace(/\/$/, ''), b = norm(schemaPath).replace(/\/$/, '');
  if (a === b) return true;
  const as = a.split('/'), bs = b.split('/');
  return as.length === bs.length && as.every((seg, i) => seg === bs[i] || seg === '{}' || bs[i] === '{}');
}

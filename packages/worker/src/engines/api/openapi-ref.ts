/** Resolve an internal OpenAPI JSON Pointer (`#/components/schemas/...`) safely without prototype traversal. */
export function resolveRef(ref: string, spec: any): any {
  if (typeof ref !== 'string' || !ref.startsWith('#/') || !spec || typeof spec !== 'object') return undefined;
  const parts = ref.slice(2).split('/').map(p => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: any = spec;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

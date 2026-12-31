export type FuzzCause = {kind: 'response schema violation' | 'undocumented status code' | 'check failed'; signature: string};
export type FuzzFinding = FuzzCause & {operations: string[]};

/** The causes named in one failed Schemathesis case. Server errors are not part of this: each one stays its own finding. */
export function fuzzCauses(body: string): FuzzCause[] {
  const causes = new Map<string, FuzzCause>();
  const add = (kind: FuzzCause['kind'], signature: string) => causes.set(signature, {kind, signature});
  for (const part of body.split(/^- (?=ST\d+ )/m).slice(1)) {
    const title = part.split('\n', 1)[0];
    if (/server error/i.test(title)) continue;
    if (/schema/i.test(title)) {
      const found = [...part.matchAll(/^ {4}(\S.*)\n\s*\n {4}Validated against the response schema for status code (\d+)\.\s*\n\s*\n {4}Schema at (\S+?):?$/gm)];
      if (!found.length) add('response schema violation', 'response schema violation');
      for (const status of new Set(found.map(m => m[2]))) {
        const same = found.filter(m => m[2] === status);
        const schema = [...new Set(same.map(m => m[3].split('/').at(-1)))].sort().join(', ');
        add('response schema violation', `answers with ${status} do not match ${schema}: ${[...new Set(same.map(m => m[1].slice(0, 120)))].sort().join('; ')}`);
      }
    } else if (/status code/i.test(title)) {
      const received = part.match(/Received: (\d+)/)?.[1];
      // A 500 is reported as a server error, not as a missing line in the description.
      if (!received?.startsWith('5')) add('undocumented status code', received ? `undocumented status code ${received}` : 'undocumented status code');
    } else add('check failed', title.replace(/^ST\d+ /, '').trim().slice(0, 120));
  }
  return [...causes.values()];
}

/** One cause on many operations is one finding. Below `many` operations each operation keeps its own finding, one per kind. */
export function groupFuzzCauses(failed: {name: string; body: string}[], many = 3): FuzzFinding[] {
  const byCause = new Map<string, FuzzFinding>();
  for (const {name, body} of failed) for (const cause of fuzzCauses(body)) {
    const known = byCause.get(cause.signature) ?? {...cause, operations: []};
    if (!known.operations.includes(name)) known.operations.push(name);
    byCause.set(cause.signature, known);
  }
  const shared = [...byCause.values()].filter(f => f.operations.length >= many);
  const single = new Map<string, FuzzFinding>();
  for (const f of byCause.values()) if (f.operations.length < many) for (const operation of f.operations)
    if (!single.has(`${operation} ${f.kind}`)) single.set(`${operation} ${f.kind}`, {...f, operations: [operation]});
  return [...shared, ...single.values()];
}

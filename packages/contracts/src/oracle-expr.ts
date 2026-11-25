/**
 * M9 safe expression evaluator for declarative business-rule (BRD) oracles, e.g.
 * `unitTotal == round(price * (1 - discount) * 1.13)`. A small recursive-descent parser — never `eval`/`Function`.
 * Grammar: or := and ('||' and)* ; and := cmp ('&&' cmp)* ; cmp := sum (('=='|'!='|'<='|'>='|'<'|'>') sum)? ;
 * sum := term (('+'|'-') term)* ; term := unary (('*'|'/'|'%') unary)* ; unary := '-' unary | '!' unary | atom ;
 * atom := number | string | true | false | null | path | fn '(' args ')' | '(' or ')'. Paths read data fields (a.b.c).
 */
type Tok = {t: 'num' | 'str' | 'id' | 'op' | 'end'; v: string};
const FUNCS: Record<string, (...a: number[]) => number> = {
  round: (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d, floor: Math.floor, ceil: Math.ceil, abs: Math.abs,
  min: (...a) => Math.min(...a), max: (...a) => Math.max(...a),
};
const MAX_LEN = 500;

function lex(src: string): Tok[] {
  if (src.length > MAX_LEN) throw Error('Expression too long');
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) { out.push({t: 'op', v: two}); i += 2; continue; }
    if ('+-*/%()<>!,'.includes(c)) { out.push({t: 'op', v: c}); i++; continue; }
    const num = /^\d+(?:\.\d+)?/.exec(src.slice(i));
    if (num) { out.push({t: 'num', v: num[0]}); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/.exec(src.slice(i));
    if (id) { out.push({t: 'id', v: id[0]}); i += id[0].length; continue; }
    if (c === '"' || c === "'") {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw Error('Unterminated string');
      out.push({t: 'str', v: src.slice(i + 1, end)});
      i = end + 1;
      continue;
    }
    throw Error(`Unexpected character "${c}"`);
  }
  out.push({t: 'end', v: ''});
  return out;
}

export function evaluateExpression(src: string, data: Record<string, unknown>): unknown {
  const toks = lex(src);
  let p = 0;
  const peek = () => toks[p];
  const eat = (v?: string) => {
    const t = toks[p];
    if (v !== undefined && t.v !== v) throw Error(`Expected "${v}"`);
    p++;
    return t;
  };
  const read = (path: string) => path.split('.').reduce<any>((o, k) => (o && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined), data);
  const num = (v: unknown) => {
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    if (typeof n !== 'number' || !Number.isFinite(n)) throw Error('Non-numeric operand');
    return n;
  };
  let depth = 0;
  const or = (): unknown => { let l = and(); while (peek().v === '||') { eat(); const r = and(); l = !!l || !!r; } return l; };
  const and = (): unknown => { let l = cmp(); while (peek().v === '&&') { eat(); const r = cmp(); l = !!l && !!r; } return l; };
  const cmp = (): unknown => {
    const l = sum();
    const op = peek().v;
    if (!['==', '!=', '<=', '>=', '<', '>'].includes(op)) return l;
    eat();
    const r = sum();
    const eq = (a: unknown, b: unknown) => (typeof a === 'number' || typeof b === 'number' ? Math.abs(num(a) - num(b)) < 1e-9 : a === b);
    switch (op) {
      case '==': return eq(l, r);
      case '!=': return !eq(l, r);
      case '<=': return num(l) <= num(r);
      case '>=': return num(l) >= num(r);
      case '<': return num(l) < num(r);
      default: return num(l) > num(r);
    }
  };
  const sum = (): unknown => {
    let l = term();
    while (peek().v === '+' || peek().v === '-') { const op = eat().v; const r = term(); l = op === '+' ? num(l) + num(r) : num(l) - num(r); }
    return l;
  };
  const term = (): unknown => {
    let l = unary();
    while (['*', '/', '%'].includes(peek().v)) {
      const op = eat().v;
      const r = num(unary());
      if (op !== '*' && r === 0) throw Error('Division by zero');
      l = op === '*' ? num(l) * r : op === '/' ? num(l) / r : num(l) % r;
    }
    return l;
  };
  const unary = (): unknown => {
    if (peek().v === '-') { eat(); return -num(unary()); }
    if (peek().v === '!') { eat(); return !unary(); }
    return atom();
  };
  const atom = (): unknown => {
    if (++depth > 40) throw Error('Expression too deep');
    try {
      const t = eat();
      if (t.t === 'num') return Number(t.v);
      if (t.t === 'str') return t.v;
      if (t.t === 'op' && t.v === '(') { const v = or(); eat(')'); return v; }
      if (t.t === 'id') {
        if (t.v === 'true') return true;
        if (t.v === 'false') return false;
        if (t.v === 'null') return null;
        if (peek().v === '(') {
          const fn = FUNCS[t.v];
          if (!fn) throw Error(`Unknown function ${t.v}`);
          eat('(');
          const args: number[] = [];
          if (peek().v !== ')') { args.push(num(or())); while (peek().v === ',') { eat(); args.push(num(or())); } }
          eat(')');
          return fn(...args);
        }
        return read(t.v);
      }
      throw Error(`Unexpected token "${t.v}"`);
    } finally {
      depth--;
    }
  };
  const v = or();
  if (peek().t !== 'end') throw Error(`Unexpected token "${peek().v}"`);
  return v;
}

/** Read a dotted JSON path (`items.0.total`) from a value. */
export const jsonPath = (value: unknown, path: string): unknown =>
  path.split('.').filter(Boolean).reduce<any>((o, k) => (o && typeof o === 'object' ? (o as any)[k] : undefined), value);

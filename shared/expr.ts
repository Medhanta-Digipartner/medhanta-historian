// Calculated-tag expressions: a small, safe parser (never eval). Grammar:
//   expr := or ; or := and ('or' and)* ; and := cmp ('and' cmp)* ; cmp := add (('<'|'<='|'>'|'>='|'=='|'!=') add)?
//   add := mul (('+'|'-') mul)* ; mul := pow (('*'|'/'|'%') pow)* ; pow := unary ('^' pow)? ; unary := ('-'|'not') unary | atom
//   atom := number | [tag name] | func '(' args ')' | '(' expr ')'
// Point functions: abs sqrt exp ln log10 round(x[,n]) min(a,b,..) max(a,b,..) if(c,a,b) clamp(x,lo,hi)
// Window functions (over the last N minutes of one tag): avg([t],N) wmin([t],N) wmax([t],N) rate([t],N) (change per
// minute) total([t],N) (time integral per hour, e.g. m3/h -> m3) stddev([t],N).
// Quality of a result = worst quality of its inputs; a missing input gives no value.

export type Node =
  | { k: 'num'; v: number }
  | { k: 'tag'; name: string }
  | { k: 'un'; op: '-' | 'not'; a: Node }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'call'; fn: string; args: Node[] }
  | { k: 'win'; fn: string; tag: string; minutes: number };

const POINT_FNS: Record<string, [number, number]> = {
  abs: [1, 1], sqrt: [1, 1], exp: [1, 1], ln: [1, 1], log10: [1, 1], round: [1, 2], min: [2, 20], max: [2, 20], if: [3, 3], clamp: [3, 3],
};
export const WINDOW_FNS = ['avg', 'wmin', 'wmax', 'rate', 'total', 'stddev'] as const;

export class ExprError extends Error {}

type Tok = { t: 'num'; v: number } | { t: 'tag'; v: string } | { t: 'id'; v: string } | { t: 'op'; v: string };

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9.]/.test(c)) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
      if (!m) throw new ExprError(`bad number at ${i + 1}`);
      out.push({ t: 'num', v: Number(m[0]) }); i += m[0].length; continue;
    }
    if (c === '[') {
      const j = src.indexOf(']', i);
      if (j < 0) throw new ExprError('missing ]');
      const name = src.slice(i + 1, j).trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$/.test(name)) throw new ExprError(`bad tag name [${name}]`);
      out.push({ t: 'tag', v: name }); i = j + 1; continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!;
      out.push({ t: 'id', v: m[0].toLowerCase() }); i += m[0].length; continue;
    }
    const two = src.slice(i, i + 2);
    if (['<=', '>=', '==', '!='].includes(two)) { out.push({ t: 'op', v: two }); i += 2; continue; }
    if ('+-*/%^(),<>'.includes(c)) { out.push({ t: 'op', v: c }); i++; continue; }
    throw new ExprError(`unexpected "${c}" at ${i + 1}`);
  }
  return out;
}

export function parse(src: string): Node {
  if (src.length > 500) throw new ExprError('expression too long (max 500 characters)');
  const toks = lex(src);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => { const t = peek(); return t?.t === 'op' && t.v === v; };
  const isId = (v: string) => { const t = peek(); return t?.t === 'id' && t.v === v; };
  const expect = (v: string) => { if (!isOp(v)) throw new ExprError(`expected "${v}"`); p++; };
  let depth = 0;

  const or = (): Node => { let a = and(); while (isId('or')) { p++; a = { k: 'bin', op: 'or', a, b: and() }; } return a; };
  const and = (): Node => { let a = cmp(); while (isId('and')) { p++; a = { k: 'bin', op: 'and', a, b: cmp() }; } return a; };
  const cmp = (): Node => {
    const a = add();
    const t = peek();
    if (t?.t === 'op' && ['<', '<=', '>', '>=', '==', '!='].includes(t.v)) { p++; return { k: 'bin', op: t.v, a, b: add() }; }
    return a;
  };
  const add = (): Node => {
    let a = mul();
    for (;;) { const t = peek(); if (t?.t === 'op' && (t.v === '+' || t.v === '-')) { p++; a = { k: 'bin', op: t.v, a, b: mul() }; } else return a; }
  };
  const mul = (): Node => {
    let a = pow();
    for (;;) { const t = peek(); if (t?.t === 'op' && '*/%'.includes(t.v)) { p++; a = { k: 'bin', op: t.v, a, b: pow() }; } else return a; }
  };
  const pow = (): Node => { const a = unary(); if (isOp('^')) { p++; return { k: 'bin', op: '^', a, b: pow() }; } return a; };
  const unary = (): Node => {
    if (isOp('-')) { p++; return { k: 'un', op: '-', a: unary() }; }
    if (isId('not')) { p++; return { k: 'un', op: 'not', a: unary() }; }
    return atom();
  };
  const atom = (): Node => {
    const t = peek();
    if (!t) throw new ExprError('expression ends too early');
    if (++depth > 60) throw new ExprError('expression nested too deeply');
    try {
      if (t.t === 'num') { p++; return { k: 'num', v: t.v }; }
      if (t.t === 'tag') { p++; return { k: 'tag', name: t.v }; }
      if (t.t === 'op' && t.v === '(') { p++; const e = or(); expect(')'); return e; }
      if (t.t === 'id') {
        if (t.v === 'true' || t.v === 'false') { p++; return { k: 'num', v: t.v === 'true' ? 1 : 0 }; }
        p++;
        expect('(');
        const args: Node[] = [];
        if (!isOp(')')) { args.push(or()); while (isOp(',')) { p++; args.push(or()); } }
        expect(')');
        if ((WINDOW_FNS as readonly string[]).includes(t.v)) {
          const [tag, n] = args;
          if (args.length !== 2 || tag?.k !== 'tag' || n?.k !== 'num' || n.v <= 0 || n.v > 1440) {
            throw new ExprError(`${t.v}([tag], minutes): minutes 1..1440`);
          }
          return { k: 'win', fn: t.v, tag: tag.name, minutes: n.v };
        }
        const ar = POINT_FNS[t.v];
        if (!ar) throw new ExprError(`unknown function ${t.v}`);
        if (args.length < ar[0] || args.length > ar[1]) throw new ExprError(`${t.v} takes ${ar[0] === ar[1] ? ar[0] : `${ar[0]}-${ar[1]}`} arguments`);
        return { k: 'call', fn: t.v, args };
      }
      throw new ExprError(`unexpected "${t.v}"`);
    } finally { depth--; }
  };
  const e = or();
  if (p < toks.length) throw new ExprError(`unexpected "${(toks[p] as { v: unknown }).v}"`);
  return e;
}

/** Tag names an expression reads (point inputs and window inputs). */
export function inputs(n: Node, out = new Set<string>()): Set<string> {
  if (n.k === 'tag' || n.k === 'win') out.add(n.k === 'tag' ? n.name : n.tag);
  else if (n.k === 'un') inputs(n.a, out);
  else if (n.k === 'bin') { inputs(n.a, out); inputs(n.b, out); }
  else if (n.k === 'call') n.args.forEach((a) => inputs(a, out));
  return out;
}
export function windows(n: Node, out: Extract<Node, { k: 'win' }>[] = []) {
  if (n.k === 'win') out.push(n);
  else if (n.k === 'un') windows(n.a, out);
  else if (n.k === 'bin') { windows(n.a, out); windows(n.b, out); }
  else if (n.k === 'call') n.args.forEach((a) => windows(a, out));
  return out;
}
export const winKey = (w: { fn: string; tag: string; minutes: number }) => `${w.fn}(${w.tag},${w.minutes})`;

/** Evaluates with point values and precomputed window values; null when an input is missing or the result is not finite. */
export function evaluate(n: Node, point: (name: string) => number | null, win: (key: string) => number | null): number | null {
  const ev = (x: Node): number | null => {
    switch (x.k) {
      case 'num': return x.v;
      case 'tag': return point(x.name);
      case 'win': return win(winKey(x));
      case 'un': { const a = ev(x.a); return a == null ? null : x.op === '-' ? -a : a ? 0 : 1; }
      case 'bin': {
        const a = ev(x.a); const b = ev(x.b);
        if (a == null || b == null) return null;
        switch (x.op) {
          case '+': return a + b; case '-': return a - b; case '*': return a * b;
          case '/': return b === 0 ? null : a / b; case '%': return b === 0 ? null : a % b; case '^': return a ** b;
          case '<': return +(a < b); case '<=': return +(a <= b); case '>': return +(a > b); case '>=': return +(a >= b);
          case '==': return +(a === b); case '!=': return +(a !== b);
          case 'and': return +(!!a && !!b); case 'or': return +(!!a || !!b);
        }
        return null;
      }
      case 'call': {
        if (x.fn === 'if') { const c = ev(x.args[0]!); return c == null ? null : ev(c ? x.args[1]! : x.args[2]!); }
        const v = x.args.map(ev);
        if (v.some((y) => y == null)) return null;
        const a = v as number[];
        switch (x.fn) {
          case 'abs': return Math.abs(a[0]!); case 'sqrt': return a[0]! < 0 ? null : Math.sqrt(a[0]!);
          case 'exp': return Math.exp(a[0]!); case 'ln': return a[0]! <= 0 ? null : Math.log(a[0]!);
          case 'log10': return a[0]! <= 0 ? null : Math.log10(a[0]!);
          case 'round': { const f = 10 ** Math.round(a[1] ?? 0); return Math.round(a[0]! * f) / f; }
          case 'min': return Math.min(...a); case 'max': return Math.max(...a);
          case 'clamp': return Math.min(Math.max(a[0]!, a[1]!), a[2]!);
        }
        return null;
      }
    }
  };
  const r = ev(n);
  return r != null && Number.isFinite(r) ? r : null;
}

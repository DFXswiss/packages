// A small evaluator of GitHub Actions expressions, enough for the conditions of .github/workflows/pr.yaml: context
// paths (github.event.action), quoted texts, numbers, true, false, null, !, ==, !=, &&, || and parentheses, and the
// functions format(), contains() and always(). It follows the rules of GitHub's expression syntax: texts compare ignoring case,
// values of different types compare as numbers (null 0, a boolean 0 or 1, a text its number or NaN, an object or array
// NaN), && and || return one of their operands, and false, 0, '', null and NaN are falsy. Anything else throws, so a
// condition the evaluator cannot read fails its test instead of passing it.

export type Context = Record<string, unknown>;

type Token = { kind: 'str' | 'num' | 'id' | 'op'; value: string };

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const re = /\s*(?:('(?:[^']|'')*')|(\d+(?:\.\d+)?)|([A-Za-z_][A-Za-z0-9_.-]*)|(&&|\|\||==|!=|[!(),]))/y;
  let at = 0;
  while (at < text.length) {
    if (/^\s*$/.test(text.slice(at))) break;
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m) throw new Error(`cannot read the expression at: ${text.slice(at)}`);
    at = re.lastIndex;
    if (m[1] !== undefined) tokens.push({ kind: 'str', value: m[1].slice(1, -1).replace(/''/g, "'") });
    else if (m[2] !== undefined) tokens.push({ kind: 'num', value: m[2] });
    else if (m[3] !== undefined) tokens.push({ kind: 'id', value: m[3] });
    else tokens.push({ kind: 'op', value: m[4] });
  }
  return tokens;
}

function toNumber(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return v.trim() === '' ? 0 : Number(v);
  return NaN;
}

export function truthy(v: unknown): boolean {
  return !(v === false || v === 0 || v === '' || v === null || v === undefined || Number.isNaN(v));
}

export function looseEqual(a: unknown, b: unknown): boolean {
  const na = a === undefined ? null : a;
  const nb = b === undefined ? null : b;
  if (typeof na === 'string' && typeof nb === 'string') return na.toLowerCase() === nb.toLowerCase();
  if (typeof na === typeof nb && (typeof na === 'object' || typeof na === 'boolean' || typeof na === 'number')) {
    if (na === null || nb === null) return na === nb;
    return na === nb;
  }
  return toNumber(na) === toNumber(nb);
}

function text(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

const FUNCTIONS: Record<string, (args: unknown[]) => unknown> = {
  format: ([pattern, ...rest]) =>
    text(pattern).replace(/\{(\d+)\}/g, (_, i: string) => {
      if (Number(i) >= rest.length) throw new Error(`format() has no argument ${i}`);
      return text(rest[Number(i)]);
    }),
  contains: ([haystack, needle]) =>
    Array.isArray(haystack)
      ? haystack.some((item) => looseEqual(item, needle))
      : text(haystack).toLowerCase().includes(text(needle).toLowerCase()),
  // The status function of a job condition: true whatever the jobs it needs gave, also when they failed or the run
  // was cancelled.
  always: (args) => {
    if (args.length) throw new Error('always() takes no argument');
    return true;
  },
};

function lookup(path: string, ctx: Context): unknown {
  let value: unknown = ctx;
  for (const part of path.split('.')) {
    if (value === null || value === undefined || typeof value !== 'object') return null;
    value = (value as Record<string, unknown>)[part];
  }
  return value === undefined ? null : value;
}

// The value of one expression (the text inside ${{ }}, or a bare `if:` condition).
export function evaluate(expression: string, ctx: Context): unknown {
  const tokens = tokenize(expression);
  let i = 0;
  const peek = () => tokens[i];
  const take = (value: string) => {
    if (tokens[i]?.kind !== 'op' || tokens[i].value !== value) throw new Error(`expected ${value} in: ${expression}`);
    i++;
  };
  function primary(): unknown {
    const t = tokens[i++];
    if (!t) throw new Error(`unexpected end of: ${expression}`);
    if (t.kind === 'str') return t.value;
    if (t.kind === 'num') return Number(t.value);
    if (t.kind === 'op' && t.value === '(') {
      const v = or();
      take(')');
      return v;
    }
    if (t.kind === 'op' && t.value === '!') return !truthy(primary());
    if (t.kind === 'id') {
      if (t.value === 'true') return true;
      if (t.value === 'false') return false;
      if (t.value === 'null') return null;
      if (peek()?.kind === 'op' && peek().value === '(') {
        const fn = FUNCTIONS[t.value];
        if (!fn) throw new Error(`unknown function ${t.value}() in: ${expression}`);
        i++;
        const args: unknown[] = [];
        if (!(peek()?.kind === 'op' && peek().value === ')')) {
          args.push(or());
          while (peek()?.kind === 'op' && peek().value === ',') {
            i++;
            args.push(or());
          }
        }
        take(')');
        return fn(args);
      }
      return lookup(t.value, ctx);
    }
    throw new Error(`unexpected ${t.value} in: ${expression}`);
  }
  function equality(): unknown {
    let v = primary();
    while (peek()?.kind === 'op' && (peek().value === '==' || peek().value === '!=')) {
      const op = tokens[i++].value;
      const r = primary();
      v = op === '==' ? looseEqual(v, r) : !looseEqual(v, r);
    }
    return v;
  }
  function and(): unknown {
    let v = equality();
    while (peek()?.kind === 'op' && peek().value === '&&') {
      i++;
      const r = equality();
      v = truthy(v) ? r : v;
    }
    return v;
  }
  function or(): unknown {
    let v = and();
    while (peek()?.kind === 'op' && peek().value === '||') {
      i++;
      const r = and();
      v = truthy(v) ? v : r;
    }
    return v;
  }
  const result = or();
  if (i < tokens.length) throw new Error(`unread rest of: ${expression}`);
  return result;
}

// A workflow value that may hold ${{ }} parts: a value that is exactly one ${{ }} gives that value, otherwise the
// text with every part replaced.
export function render(value: string, ctx: Context): unknown {
  const whole = /^\$\{\{([\s\S]*)\}\}$/.exec(value.trim());
  if (whole && !whole[1].includes('}}')) return evaluate(whole[1], ctx);
  return value.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, inner: string) => text(evaluate(inner, ctx)));
}

// A job condition: `if:` with or without ${{ }}.
export function conditionValue(cond: unknown, ctx: Context): boolean {
  if (cond === undefined || cond === null) return true;
  if (typeof cond === 'boolean') return cond;
  return truthy(render(String(cond).trim().startsWith('${{') ? String(cond) : `\${{ ${cond} }}`, ctx));
}

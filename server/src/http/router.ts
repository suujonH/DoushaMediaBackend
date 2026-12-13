// Small ASP.NET-style router: literals are case-insensitive, parameters keep their case.

export interface RouteMatch<H> { handler: H; params: Record<string, string> }

interface Route<H> {
  regex: RegExp;
  names: string[];
  methods: Set<string>;
  order: number;
  ranks: number[];
  handler: H;
}

// Segment ranks: literal 0, mixed literal+placeholder 1, constrained single placeholder 2, plain single placeholder 3, catch-all 4.
const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');

function compileSegment(segment: string, names: string[]): { source: string; rank: number } {
  const placeholder = /\{([^}]*)\}/g;
  let source = '';
  let last = 0;
  let count = 0;
  let constrained = false;
  let literalChars = 0;
  for (const m of segment.matchAll(placeholder)) {
    const literal = segment.slice(last, m.index);
    literalChars += literal.length;
    source += escapeRegex(literal);
    last = m.index + m[0].length;
    const [name, constraint, ...extra] = m[1].split(':');
    if (!name || name.startsWith('*') || extra.length > 0) throw new Error(`Invalid route segment: ${segment}`);
    names.push(name);
    count++;
    if (constraint === undefined) {
      source += '([^/]+?)';
    } else if (constraint === 'int' || constraint === 'long') {
      source += '(-?\\d+)';
      constrained = true;
    } else {
      throw new Error(`Unsupported route constraint: ${constraint}`);
    }
  }
  const tail = segment.slice(last);
  literalChars += tail.length;
  source += escapeRegex(tail);
  if (/[{}]/.test(tail)) throw new Error(`Invalid route segment: ${segment}`);
  if (count === 0) return { source, rank: 0 };
  if (literalChars > 0 || count > 1) return { source, rank: 1 };
  return { source, rank: constrained ? 2 : 3 };
}

function compare(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export class Router<H> {
  private readonly routes: Route<H>[] = [];

  add(methods: string | readonly string[], pattern: string, handler: H): void {
    if (!pattern.startsWith('/')) throw new Error(`Route must start with '/': ${pattern}`);
    const list = typeof methods === 'string' ? [methods] : methods;
    const names: string[] = [];
    const ranks: number[] = [];
    let source = '';
    if (pattern === '/') {
      source = '/';
    } else {
      const segments = pattern.slice(1).split('/');
      segments.forEach((segment, i) => {
        if (segment.startsWith('{*') && segment.endsWith('}')) {
          if (i !== segments.length - 1) throw new Error(`Catch-all must be the last segment: ${pattern}`);
          const name = segment.slice(2, -1);
          if (!name) throw new Error(`Invalid route segment: ${segment}`);
          names.push(name);
          ranks.push(4);
          source += '(?:/(.*))?';
        } else {
          if (segment === '') throw new Error(`Empty route segment: ${pattern}`);
          const compiled = compileSegment(segment, names);
          ranks.push(compiled.rank);
          source += '/' + compiled.source;
        }
      });
    }
    this.routes.push({
      regex: new RegExp(`^${source}$`, 'i'),
      names,
      methods: new Set(list.map(m => m.toUpperCase())),
      order: this.routes.length,
      ranks,
      handler,
    });
  }

  match(method: string, pathname: string): RouteMatch<H> | null {
    const verb = method.toUpperCase();
    const path = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
    let best: Route<H> | null = null;
    let bestExplicit = false;
    let bestMatch: RegExpExecArray | null = null;
    for (const route of this.routes) {
      const explicit = route.methods.has(verb);
      if (!explicit && !(verb === 'HEAD' && route.methods.has('GET'))) continue;
      const m = route.regex.exec(path);
      if (!m) continue;
      if (best) {
        const c = compare(route.ranks, best.ranks);
        if (c > 0 || (c === 0 && (bestExplicit || !explicit))) continue; // ties keep the earlier route
      }
      best = route;
      bestExplicit = explicit;
      bestMatch = m;
    }
    if (!best || !bestMatch) return null;
    const params: Record<string, string> = {};
    best.names.forEach((name, i) => {
      params[name] = decode(bestMatch![i + 1] ?? '');
    });
    return { handler: best.handler, params };
  }
}

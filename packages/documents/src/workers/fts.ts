// Web search syntax (what Postgres's websearch_to_tsquery reads) turned into an FTS5 MATCH
// expression. Every term is double-quoted and holds only letters and digits, so no FTS5 operator
// (NEAR, *, ^, column filters, parentheses) a person typed survives: a query answers hits or
// none, never a syntax error.

/** The words Postgres's `english` configuration drops (the Snowball English stop list). */
export const STOP_WORDS: ReadonlySet<string> = new Set(
  `i me my myself we our ours ourselves you your yours yourself yourselves he him his himself she
  her hers herself it its itself they them their theirs themselves what which who whom this that
  these those am is are was were be been being have has had having do does did doing a an the and
  but if or because as until while of at by for with about against between into through during
  before after above below to from up down in out on off over under again further then once here
  there when where why how all any both each few more most other some such no nor not only own
  same so than too very s t can will just don should now`.split(/\s+/),
);

interface Term {
  words: string[];
  /** A quoted phrase keeps its stop words; a bare word that is one is dropped. */
  phrase: boolean;
}

interface Parsed {
  /** OR groups, ANDed together. */
  groups: Term[][];
  excluded: Term[];
}

const runs = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function parse(q: string): Parsed {
  const groups: Term[][] = [];
  const excluded: Term[] = [];
  let pendingOr = false;
  let i = 0;
  while (i < q.length) {
    if (/\s/.test(q[i]!)) {
      i++;
      continue;
    }
    let neg = false;
    if (q[i] === '-') {
      neg = true;
      i++;
    }
    let raw: string;
    let quoted = false;
    if (q[i] === '"') {
      const end = q.indexOf('"', i + 1);
      raw = q.slice(i + 1, end < 0 ? q.length : end);
      i = end < 0 ? q.length : end + 1;
      quoted = true;
    } else {
      let j = i;
      while (j < q.length && !/\s/.test(q[j]!)) j++;
      raw = q.slice(i, j);
      i = j;
    }
    if (!quoted && !neg && raw === 'OR') {
      if (groups.length > 0) pendingOr = true;
      continue;
    }
    const words = runs(raw);
    if (words.length === 0) continue;
    const term: Term = { words, phrase: quoted || words.length > 1 };
    if (!term.phrase && STOP_WORDS.has(words[0]!)) continue;
    if (neg) excluded.push(term);
    else if (pendingOr) groups[groups.length - 1]!.push(term);
    else groups.push([term]);
    pendingOr = false;
  }
  return { groups, excluded };
}

const quote = (t: Term) => `"${t.words.join(' ')}"`;

/** The FTS5 MATCH expression for a web search query; null when there is nothing to search for. */
export function toFtsQuery(websearch: string): string | null {
  const { groups, excluded } = parse(websearch);
  if (groups.length === 0) return null;
  const positive = groups
    .map((g) => (g.length === 1 ? quote(g[0]!) : `(${g.map(quote).join(' OR ')})`))
    .join(' AND ');
  return [positive, ...excluded.map((t) => `NOT ${quote(t)}`)].join(' ');
}

/**
 * The most words the relaxed pass counts: each is bound twice in its query (counting and
 * ordering), under SQLite's 100 bound parameters on Durable Objects.
 */
export const MAX_RELAXED_WORDS = 16;

/**
 * The relaxed query: the searched words (the first MAX_RELAXED_WORDS distinct ones), ORed, for
 * sections that hold only some of them (the excluded terms still excluded).
 * Null when the query has fewer than two distinct words to relax.
 */
export function relaxedFtsQuery(websearch: string): { match: string; words: string[] } | null {
  const { groups, excluded } = parse(websearch);
  const words: string[] = [];
  for (const g of groups)
    for (const t of g)
      for (const w of t.words)
        if (!STOP_WORDS.has(w) && !words.includes(w) && words.length < MAX_RELAXED_WORDS)
          words.push(w);
  if (words.length < 2) return null;
  const any = words.map((w) => `"${w}"`).join(' OR ');
  // Excluded terms stay excluded.
  const match = excluded.length
    ? [`(${any})`, ...excluded.map((t) => `NOT ${quote(t)}`)].join(' ')
    : any;
  return { match, words };
}

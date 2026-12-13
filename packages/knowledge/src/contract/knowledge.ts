// Knowledge extraction from wiki page bodies, shared by the server (moments, graph export) and
// tests. A page is read as blocks (paragraphs, list items, table rows) under a heading path; each
// block's citations become "moments" (clip-ready session ranges) described by the block's text and
// tagged with the pages it links.

import {
  WIKI_LINK,
  type WikiCitation,
  wikiCitationSpans,
  wikiCitations,
  wikiLinkTargets,
} from './wikiLinks.ts';

/**
 * Most citations a list item can have and still be read as one story: every link of such an item
 * tags each of its citations (see the server's loadKnowledge).
 */
export const STORY_CITATIONS = 3;

/**
 * A 2-character entity name in capitals ("AI", "UK"): too short to match case-insensitively, so it
 * tags free text (topics, events, transcript lines) only as that exact capitalised word.
 */
export const shortCapsName = (name: string): boolean => /^\p{Lu}[\p{Lu}\p{N}]$/u.test(name.trim());

/**
 * Whether a page title or alias can tag free text: 3+ characters (whole words, any case), or a
 * shortCapsName. Shorter names ("Al", "x") never tag; wiki.lint lists them.
 */
export const taggableName = (name: string): boolean =>
  name.trim().length >= 3 || shortCapsName(name);

/** One citation of a block with the words that make its claim. */
export interface BlockCitation {
  citation: WikiCitation;
  /** The sentence the citation closes (from its start up to the citation), citations removed. */
  text: string;
  /**
   * [[link]] targets in that sentence. In a table row, also the links of the cells before the
   * citation's cell (the row's subject, e.g. the recap a guide row is about), not those after it.
   */
  links: string[];
  /**
   * [[link]] targets from the start of the block to the end of the citation's sentence (the next
   * sentence end after the citation): what a one-citation paragraph tags, so a link in a later
   * sentence stays out (#434).
   */
  linksSoFar: string[];
  /** Offset in the block's Markdown where the citation's sentence ends (see linksSoFar). */
  sentenceEnd: number;
}

export interface WikiBlock {
  /** 1-based position among the page's blocks. */
  ord: number;
  /** Headings above the block, outermost first (without the `#` marks). */
  headings: string[];
  /** The block as written. */
  markdown: string;
  /** Readable text: links and citations replaced by their labels, emphasis and code marks removed. */
  text: string;
  /** Session citations in the block, in order. */
  citations: WikiCitation[];
  /** Distinct [[link]] targets in the block, as written. */
  links: string[];
  /** Each citation with its own sentence and links (same order as `citations`). */
  claims: BlockCitation[];
}

export interface WikiSection {
  /** 1-based position among the page's sections (0 is never used; the intro is 1 when present). */
  ord: number;
  /** Headings of the section, outermost first; empty for the text before the first heading. */
  headings: string[];
  markdown: string;
  text: string;
  citations: WikiCitation[];
  links: string[];
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/**
 * An ATX heading, `[line, hashes, text]`, or null — what `/^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/`
 * matched (up to 3 spaces, 1–6 `#`, whitespace, the text with trailing whitespace and `#`s
 * stripped), in linear time: that pattern backtracks cubically on long whitespace/`#` runs.
 */
export function parseHeading(line: string): [string, string, string] | null {
  let i = 0;
  while (i < 3 && line[i] === ' ') i++;
  let j = i;
  while (j < line.length && line[j] === '#') j++;
  const level = j - i;
  if (level < 1 || level > 6 || j >= line.length || !/\s/.test(line[j]!)) return null;
  // The longest suffix of the form whitespace* #* whitespace* goes; the text keeps the rest.
  let end = line.length;
  while (end > j && /\s/.test(line[end - 1]!)) end--;
  while (end > j && line[end - 1] === '#') end--;
  while (end > j && /\s/.test(line[end - 1]!)) end--;
  let start = j;
  while (start < end && /\s/.test(line[start]!)) start++;
  return [line, line.slice(i, j), line.slice(start, end)];
}

const HEADING = { exec: parseHeading };

/** A heading of a page and the lines it covers (its subsections included), as line indexes. */
export interface PageOutlineItem {
  /** Headings from the top of the page down to this one, as read. */
  trail: string[];
  level: number;
  /** The heading's line, and the line after the last one it covers (exclusive). */
  from: number;
  to: number;
}

/** The headings of a body (not inside code fences), each with the lines it covers. */
export function pageOutline(bodyMd: string): PageOutlineItem[] {
  const lines = bodyMd.split('\n');
  const out: PageOutlineItem[] = [];
  const open: PageOutlineItem[] = [];
  let fence: string | null = null;
  lines.forEach((line, n) => {
    const f = FENCE.exec(line);
    if (f) {
      fence = fence ? (line.trimStart().startsWith(fence) ? null : fence) : f[1]!;
      return;
    }
    if (fence) return;
    const h = parseHeading(line);
    if (!h) return;
    const level = h[1].length;
    while (open.length && open.at(-1)!.level >= level) open.pop()!.to = n;
    const item = {
      trail: [...open.map((o) => o.trail.at(-1)!), plainText(h[2]).trim()],
      level,
      from: n,
      to: lines.length,
    };
    open.push(item);
    out.push(item);
  });
  return out;
}

const normHeading = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The part of a body under the heading `want` (case and spacing ignored), from its heading line
 * through its subsections: `want` is a heading trail as wiki.search returns it ("Claims",
 * "Setup > Install") or a heading's own text. `matches` lists the candidates when none or several
 * fit, and the page's headings when none does.
 */
export function sectionExcerpt(
  bodyMd: string,
  want: string,
): { trail: string[]; markdown: string } | { trail: null; matches: string[]; ambiguous: boolean } {
  const outline = pageOutline(bodyMd);
  const w = normHeading(want);
  const byTrail = outline.filter((o) => normHeading(o.trail.join(' > ')) === w);
  const found = byTrail.length
    ? byTrail
    : outline.filter((o) => normHeading(o.trail.at(-1)!) === w);
  if (found.length !== 1)
    return {
      trail: null,
      matches: (found.length ? found : outline).map((o) => o.trail.join(' > ')),
      ambiguous: found.length > 1,
    };
  const o = found[0]!;
  return {
    trail: o.trail,
    markdown: bodyMd.split('\n').slice(o.from, o.to).join('\n').replace(/\s+$/, ''),
  };
}

/**
 * wiki.patch `appendTo`: `text` on a new line at the end of the section under `heading` (after
 * its last non-blank line, subsections included; blank lines before the next heading kept).
 * `heading` is "## Name" (that level) or "Name" (any level), case and spacing ignored; headings
 * in code fences don't count. `error` says why not when no heading or several match.
 */
export function appendToSection(
  bodyMd: string,
  heading: string,
  text: string,
): { bodyMd: string } | { error: string } {
  const h = parseHeading(heading.trim());
  const level = h ? h[1].length : null;
  const want = normHeading(h ? h[2] : heading);
  const outline = pageOutline(bodyMd);
  const found = outline.filter(
    (o) => (level === null || o.level === level) && normHeading(o.trail.at(-1)!) === want,
  );
  const shown = `"${heading.trim()}"`;
  if (found.length !== 1) {
    if (found.length > 1)
      return {
        error: `appendTo ${shown} matches ${found.length} headings of the page; name one that occurs once (with its #s for the level). Nothing was saved.`,
      };
    const names = outline.slice(0, 20).map((o) => `${'#'.repeat(o.level)} ${o.trail.at(-1)}`);
    return {
      error: `appendTo ${shown}: the page has no such heading${names.length ? ` (its headings: ${names.join(', ')}${outline.length > 20 ? ', …' : ''})` : ' (it has no headings)'}. Nothing was saved.`,
    };
  }
  const o = found[0]!;
  const lines = bodyMd.split('\n');
  let last = o.to - 1;
  while (last > o.from && !lines[last]!.trim()) last--;
  lines.splice(last + 1, 0, ...text.replace(/\n+$/, '').split('\n'));
  return { bodyMd: lines.join('\n') };
}
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,3}[.)])\s+/;

/** What a block is: a list item, a table row or a paragraph. */
export function blockKind(markdown: string): 'list' | 'row' | 'paragraph' {
  if (LIST_ITEM.test(markdown)) return 'list';
  return markdown.trimStart().startsWith('|') ? 'row' : 'paragraph';
}
const TABLE_ROW = /^\s*\|/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/**
 * `text.replace(/\[\[[^\]\n]*\]\]/g, fn)` in linear time: that pattern rescans to the line end from
 * every `[[` when no `]]` closes it. A match runs from `[[` to the first `]` on its line, which
 * must be followed by a second `]`.
 */
export function replaceDoubleBrackets(text: string, fn: (match: string) => string): string {
  let out = '';
  let last = 0;
  let i = text.indexOf('[[');
  while (i >= 0) {
    let j = i + 2;
    while (j < text.length && text[j] !== ']' && text[j] !== '\n') j++;
    if (text[j] === ']' && text[j + 1] === ']') {
      out += text.slice(last, i) + fn(text.slice(i, j + 2));
      last = j + 2;
      i = text.indexOf('[[', last);
    } else i = text.indexOf('[[', j);
  }
  return out + text.slice(last);
}

/**
 * Each `|` with the whitespace around it replaced by `sep`, as the regex `\s*\|\s*` (global) did,
 * in linear time: that pattern is quadratic on long whitespace runs.
 */
function replacePipes(text: string, sep: string): string {
  if (!text.includes('|')) return text;
  const parts = text.split('|');
  return parts
    .map((part, i) => {
      let p = part;
      if (i > 0) p = p.trimStart();
      if (i < parts.length - 1) p = p.trimEnd();
      return p;
    })
    .join(sep);
}

/** `text.replace(/[\s.,;:]+$/, '')` in linear time. */
function trimEndPunctuation(text: string): string {
  let end = text.length;
  while (end > 0 && (/\s/.test(text[end - 1]!) || '.,;:'.includes(text[end - 1]!))) end--;
  return text.slice(0, end);
}

/**
 * Markdown → readable text: citations and links become their labels (a bare citation `[@…]`
 * disappears; `citations: false` drops citations entirely), [[Title|label]] becomes label,
 * emphasis/code/heading/list/quote marks go, table pipes become " · ", whitespace collapses.
 * Emphasis spans are bounded (one line, a few hundred characters) so long text stays linear.
 */
export function plainText(markdown: string, opts: { citations?: boolean } = {}): string {
  const text = (opts.citations === false ? withoutCitations(markdown) : markdown)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\[\[([^[\]|\n]+?)(?:\\?\|([^[\]\n]+?))?\]\]/g, (_, t: string, l?: string) =>
      (l ?? t).trim(),
    )
    .replace(/(?<!\])\[@[^\s[\]\\]+\](?![([])/g, '')
    .replace(/!?\[((?:\\.|[^\\[\]\n])*)\]\([^)\n]*\)/g, (_, l: string) => l.replace(/\\(.)/g, '$1'))
    .replace(/^ {0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/(\*\*|__)([^\n]{1,300}?)\1/g, '$2')
    .replace(/(?<![\w*])([*_])(?!\s)([^\n]{1,300}?)(?<!\s)\1(?![\w*])/g, '$2')
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/\\\|/g, '|');
  return replacePipes(text, ' · ')
    .replace(/^ · | · $/g, '')
    .replace(/\s+/g, ' ')
    .replace(/([([]) /g, '$1')
    .replace(/ ([)\],.;:!?])/g, '$1')
    .replace(/\(\)|\[\]/g, '')
    .trim();
}

/** Every citation span of a block, short forms included whatever their session. */
const allCitationSpans = (markdown: string) => wikiCitationSpans(markdown, '_');

/** Markdown with every citation cut out (short forms too, whatever their session). */
function withoutCitations(markdown: string): string {
  let out = '';
  let last = 0;
  for (const c of allCitationSpans(markdown)) {
    out += markdown.slice(last, c.start);
    last = c.end;
  }
  return out + markdown.slice(last);
}

/** `markdown` with each span replaced by as many spaces (offsets unchanged). */
function blankSpans(markdown: string, spans: { start: number; end: number }[]): string {
  let out = '';
  let last = 0;
  for (const s of spans) {
    out += markdown.slice(last, s.start) + ' '.repeat(s.end - s.start);
    last = s.end;
  }
  return out + markdown.slice(last);
}

/**
 * `text` with the sentence ends inside double quotations blanked (same length), except one that
 * closes the quotation: a quote of several sentences ("Like, after talking to Drew a bunch. Let's
 * do some coke") stays part of the sentence that quotes it, so its citation's claim keeps the
 * speaker's name instead of being only the quote's last sentence.
 */
function withoutQuoteStops(text: string): string {
  return text.replace(/"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g, (q) => {
    const inner = q.slice(1, -1).replace(/[.!?;](?=.)/g, ',');
    return q[0] + inner + q[q.length - 1];
  });
}

/** Titles before a name ("Dr. Drew"): their full stop never ends a sentence. */
const TITLE_ABBR = new Set(
  'Dr Mr Mrs Ms Mx St Prof Sgt Lt Capt Col Gen Rev Gov Sen Rep Pres Mt Ft'.split(' '),
);
/** Words whose full stop goes with the number after them ("Ep. 28", "No. 5"). */
const NUMBER_ABBR = new Set('Ep Eps No Nos Vol Pt Ch Sec'.split(' '));

/**
 * Whether the full stop at `stop` in `text` only abbreviates — a title before a name ("Dr.
 * Drew"), an initial ("J. K. Rowling", "Michael J. Fox") or "Ep. 28" — or is followed by a
 * lowercase word ("vs. the", `"Really?" he asked`), so no sentence starts after it. `next` is the
 * first character after the stop's whitespace.
 */
function notSentenceEnd(text: string, stop: number, next: string): boolean {
  if (/\p{Ll}/u.test(next)) return true;
  if (text[stop] !== '.') return false;
  const word = /[\p{L}]+$/u.exec(text.slice(Math.max(0, stop - 6), stop))?.[0] ?? '';
  // The word must start where it was found: "Mt" in "Vermont." is not an abbreviation.
  const whole = !/[\p{L}\p{N}]/u.test(text[stop - word.length - 1] ?? '');
  if (!word || !whole) return false;
  if (TITLE_ABBR.has(word)) return /[\p{Lu}X]/u.test(next);
  if (NUMBER_ABBR.has(word)) return /\d/.test(next);
  return /^\p{Lu}$/u.test(word) && /\p{Lu}/u.test(next);
}

/**
 * Where claims start in a block: offset 0, after a sentence end or semicolon (`.`, `!`, `?`, `;`
 * followed by whitespace, closing marks allowed) and after a table-cell pipe. `masked` is the block
 * with citations blanked and [[links]] filled (with `X`, so a link reads as a capitalised word),
 * so labels like "Ep. 1" and [[A|b]] don't split it. A stop that only abbreviates, or that a
 * lowercase word follows, starts no claim (notSentenceEnd); a semicolon always does.
 */
function claimStarts(masked: string): number[] {
  const starts = [0];
  for (const m of withoutQuoteStops(masked).matchAll(/[.!?;]["'\u201d\u2019)\]*_]*\s+/g)) {
    const next = m.index! + m[0].length;
    if (m[0][0] !== ';' && notSentenceEnd(masked, m.index!, masked[next] ?? '')) continue;
    starts.push(next);
  }
  for (const m of masked.matchAll(/(?<!\\)\|/g)) starts.push(m.index! + 1);
  return [...new Set(starts)].sort((a, b) => a - b);
}

const HAS_WORD = /[\p{L}\p{N}]/u;

/** The span (sorted, non-overlapping) strictly containing `offset`, by binary search. */
function spanAt<S extends { start: number; end: number }>(
  spans: S[],
  offset: number,
): S | undefined {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = spans[mid]!;
    if (offset <= s.start) hi = mid - 1;
    else if (offset >= s.end) lo = mid + 1;
    else return s;
  }
  return undefined;
}

/** Longest stretch of a sentence before its citation kept as the claim. */
const CLAIM_MAX_CHARS = 600;

/**
 * Each citation of a block with the sentence it closes: from the start of its sentence up to the
 * citation, citations removed. A citation with no words before it in its sentence (e.g. right
 * after the full stop) takes the previous sentence too. Linear in the block size per citation's
 * sentence, so blocks with hundreds of citations stay fast.
 */
function blockClaims(markdown: string, pageSessionId: string | null | undefined): BlockCitation[] {
  const all = allCitationSpans(markdown);
  const noCites = blankSpans(markdown, all);
  const masked = replaceDoubleBrackets(noCites, (l) => 'X'.repeat(l.length));
  const starts = claimStarts(masked);
  const row = markdown.trimStart().startsWith('|');
  let k = 0;
  return wikiCitationSpans(markdown, pageSessionId).map(({ start, end, ...citation }) => {
    while (k + 1 < starts.length && starts[k + 1]! <= start) k++;
    // A very long sentence (e.g. hundreds of comma-separated citations): keep its last part only.
    const capped = (at: number) => {
      if (start - at <= CLAIM_MAX_CHARS) return at;
      const cut = start - CLAIM_MAX_CHARS;
      const space = masked.indexOf(' ', cut);
      const to = space === -1 || space >= start ? cut : space + 1;
      // Citations are blanked in `masked`, so the cut can land inside one: start after it.
      const inside = spanAt(all, to);
      return inside && inside.end < start ? inside.end : to;
    };
    const own = noCites.slice(starts[k]!, start);
    const previous = k > 0 ? starts[k - 1]! : starts[k]!;
    // The links come from the citation's own sentence, unless it has nothing at all.
    const from = capped(HAS_WORD.test(own) ? starts[k]! : previous);
    // The words too — but a sentence holding only links (`…in your life?" [[Tom Segura]] [cite]`,
    // `…; [[Bert Kreischer]] [cite]`) says nothing by itself: its text reaches back to one with words.
    let t = k;
    const wordless = (at: number) =>
      !HAS_WORD.test(replaceDoubleBrackets(noCites.slice(at, start), () => ''));
    // Bounded (a few sentences, within the claim length), so huge blocks stay linear.
    while (t > 0 && k - t < 3 && start - starts[t]! <= CLAIM_MAX_CHARS && wordless(starts[t]!)) t--;
    let textFrom = capped(starts[t]!);
    if (row) {
      // In a table the cell is the unit: the text is the citation's whole cell up to it (a `;`
      // or full stop inside a cell cuts nothing off), or the nearest cell before it with words.
      let cell = masked.lastIndexOf('|', start - 1) + 1;
      for (let back = 0; back < 3 && cell > 1 && wordless(cell); back++)
        cell = masked.lastIndexOf('|', cell - 2) + 1;
      textFrom = capped(cell);
    }
    const piece = markdown.slice(from, end);
    let links = wikiLinkTargets(piece);
    // The citation's sentence ends at the next claim start after it (or with the block).
    const sentenceEnd = starts.find((s) => s >= end) ?? markdown.length;
    const linksSoFar = wikiLinkTargets(markdown.slice(0, sentenceEnd));
    if (row) {
      const cell = masked.lastIndexOf('|', start - 1);
      if (cell > 0) links = [...new Set([...wikiLinkTargets(markdown.slice(0, cell)), ...links])];
    }
    return {
      citation,
      text: trimEndPunctuation(plainText(markdown.slice(textFrom, end), { citations: false })),
      links,
      linksSoFar,
      sentenceEnd,
    };
  });
}

function finish<T extends { markdown: string }>(
  item: T,
  pageSessionId: string | null | undefined,
): T & { text: string; citations: WikiCitation[]; links: string[] } {
  return {
    ...item,
    text: plainText(item.markdown),
    citations: wikiCitations(item.markdown, pageSessionId),
    links: wikiLinkTargets(item.markdown),
  };
}

/**
 * The blocks of a page body: each paragraph, list item (with its indented continuation lines) and
 * table row (not the header rule) is one block, with the headings it sits under; a heading with a
 * citation is one as well. Fenced code is skipped. Short citations resolve to `pageSessionId` (the page's own session), as in wikiCitations.
 */
export function wikiBlocks(bodyMd: string, pageSessionId?: string | null): WikiBlock[] {
  const blocks: WikiBlock[] = [];
  const headings: { level: number; text: string }[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const markdown = current.join('\n').trim();
    current = [];
    if (!markdown) return;
    blocks.push({
      ...finish(
        { ord: blocks.length + 1, headings: headings.map((h) => h.text), markdown },
        pageSessionId,
      ),
      claims: blockClaims(markdown, pageSessionId),
    });
  };
  for (const line of bodyMd.split(/\r?\n/)) {
    const f = FENCE.exec(line);
    if (fence) {
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (f) {
      flush();
      fence = f[1]!;
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flush();
      const level = h[1]!.length;
      while (headings.length && headings[headings.length - 1]!.level >= level) headings.pop();
      headings.push({ level, text: plainText(h[2] ?? '') });
      // A heading that cites (a story heading carrying the story's whole range) is a block too,
      // under itself: its citation is the moment for the whole story, described by the heading.
      if (wikiCitations(h[2] ?? '', pageSessionId).length) {
        current = [h[2]!];
        flush();
      }
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (TABLE_ROW.test(line)) {
      flush();
      if (!TABLE_RULE.test(line)) {
        current = [line];
        flush();
      }
      continue;
    }
    if (LIST_ITEM.test(line)) flush();
    current.push(line);
  }
  flush();
  return blocks;
}

/**
 * The sections of a page body, split at every heading (any level); text before the first heading is
 * its own section. Meant as retrieval chunks: each carries its heading path, so a chunk can be
 * prefixed with "<page> › <headings>" and still say what it is about.
 */
export function wikiSections(bodyMd: string, pageSessionId?: string | null): WikiSection[] {
  const sections: WikiSection[] = [];
  const headings: { level: number; text: string }[] = [];
  let current: string[] = [];
  let currentHeadings: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const markdown = current.join('\n').trim();
    current = [];
    if (!markdown) return;
    sections.push(
      finish({ ord: sections.length + 1, headings: currentHeadings, markdown }, pageSessionId),
    );
  };
  for (const line of bodyMd.split(/\r?\n/)) {
    const f = FENCE.exec(line);
    if (fence) {
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length) fence = null;
      current.push(line);
      continue;
    }
    if (f) fence = f[1]!;
    const h = f ? null : HEADING.exec(line);
    if (h) {
      flush();
      const level = h[1]!.length;
      while (headings.length && headings[headings.length - 1]!.level >= level) headings.pop();
      headings.push({ level, text: plainText(h[2] ?? '') });
      currentHeadings = headings.map((x) => x.text);
      continue;
    }
    current.push(line);
  }
  flush();
  return sections;
}

/** A short excerpt of `text` around `at`. */
function around(text: string, at: number, width = 40): string {
  const from = Math.max(0, at - width);
  const to = Math.min(text.length, at + width);
  return `${from > 0 ? '…' : ''}${text.slice(from, to).replace(/\s+/g, ' ')}${to < text.length ? '…' : ''}`;
}

/**
 * Citations written with double brackets, `[[00:00:11]](@ses_…:11-20)` or `[[x]](/sessions/…)`
 * (#429): they save no citation — the `[[…]]` is read as a page link and the target as plain
 * text. The text of each, at most `max`.
 */
export function doubleBracketCitations(bodyMd: string, max = 5): string[] {
  const out: string[] = [];
  for (const m of bodyMd.matchAll(/\[\[[^[\]\n]*\]\]\((?:@|\/sessions\/)[^)\n]*\)/g)) {
    if (out.length >= max) break;
    out.push(m[0].length > 120 ? `${m[0].slice(0, 119)}…` : m[0]);
  }
  return out;
}

/**
 * `[[` and `]]` in a body that are part of no link (outside code), e.g. a link nested in another
 * one (`[[Tom and [[Christina]]'s Divorce]]`): they render as plain brackets. Excerpts around each,
 * at most `max`.
 */
export function strayLinkBrackets(bodyMd: string, max = 5): string[] {
  const blank = (m: string) => ' '.repeat(m.length);
  const masked = bodyMd
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(^ {0,3}\1[^\n]*$|(?![\s\S]))/gm, blank)
    .replace(/`[^`\n]*`/g, blank)
    .replace(WIKI_LINK, blank);
  const out: string[] = [];
  for (const m of masked.matchAll(/\[\[|\]\]/g)) {
    if (out.length >= max) break;
    out.push(around(bodyMd, m.index));
  }
  // A citation in double brackets forms a link, but not the one meant.
  for (const c of doubleBracketCitations(bodyMd, max - out.length))
    out.push(`${c} (a citation takes single brackets: [label](@…))`);
  return out;
}

const PROSE_SECONDS =
  /(?:\bat|\baround|\bnear|\bfrom|@)\s+~?(\d{3,5})(?:(?:\s*(?:,|and|or|to|–|-)\s*)\d{3,5})*(?![\d:,.]*\d)(?!\s*(?:,|and|or|to|–|-)?\s*\d)(?!\s*(?:%|percent|dollars?|bucks|people|pounds|lbs|years?|days?|hours?|minutes?|seconds?|feet|miles|[ap]\.?m\b|k\b|degrees|calories|subscribers|views|likes|episodes?|°))/gi;

/**
 * Raw seconds written in prose ("comes back to it at 5577 and 6182"), with a little context:
 * session times belong in citations, whose labels show the clock. Citations, links and code
 * are ignored, as are years and numbers with a unit. Heuristic: review, not an error.
 */
export function proseSeconds(bodyMd: string, max = 5): string[] {
  const blank = (m: string) => ' '.repeat(m.length);
  const masked = blankSpans(bodyMd, allCitationSpans(bodyMd))
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(^ {0,3}\1[^\n]*$|(?![\s\S]))/gm, blank)
    .replace(/`[^`\n]*`/g, blank)
    .replace(/[\s\S]+/, (t) => replaceDoubleBrackets(t, blank))
    .replace(/\]\([^)\n]*\)/g, blank);
  const out: string[] = [];
  for (const m of masked.matchAll(PROSE_SECONDS)) {
    if (out.length >= max) break;
    const n = Number(m[1]);
    // A year, or money ("from $1200" never matches; "at 1999" would).
    if (m[1]!.length === 4 && n >= 1000 && n <= 2100) continue;
    // After "around", "near" or "from" a 3-digit number is usually an age or an amount
    // ("lived to around 100"); only "at 987" / "@987" reads as a time that short.
    if (m[1]!.length === 3 && !/^(?:at|@)/i.test(m[0])) continue;
    // "stared at 160 students": a number followed by a plural noun is a count.
    // Three digits only: a longer number before a word in -s is more often a time and a verb
    // ("at 5577 comes back to it").
    if (
      m[1]!.length === 3 &&
      !m[0].startsWith('@') &&
      /^\s+[a-z]{3,}s\b/.test(masked.slice(m.index + m[0].length))
    )
      continue;
    out.push(around(bodyMd, m.index));
  }
  return out;
}

/** A citation longer than this is a stretch of the show, not a moment (wiki.lint wideCitations). */
export const WIDE_MOMENT_SEC = 180;

/**
 * Citations spanning more than WIDE_MOMENT_SEC outside tables (an episode guide row may cite a
 * whole segment), headings included: a story heading should cite the story's first beat. Each as
 * "<span> s: <excerpt of its block>", at most `max`. Review, not errors.
 */
export function wideCitations(bodyMd: string, pageSessionId?: string | null, max = 5): string[] {
  const out: string[] = [];
  for (const b of wikiBlocks(bodyMd, pageSessionId)) {
    if (blockKind(b.markdown) === 'row') continue;
    for (const c of b.citations) {
      if (out.length >= max) return out;
      if (c.endSec == null || c.endSec - c.startSec <= WIDE_MOMENT_SEC) continue;
      const excerpt = b.text.length > 80 ? `${b.text.slice(0, 79)}…` : b.text;
      out.push(`${Math.round(c.endSec - c.startSec)} s: ${excerpt}`);
    }
  }
  return out;
}

/**
 * Words about how the page was made rather than about the show ("the transcript has", "labelled
 * as", "heard as", "diarization", "speaker label"): a reader never sees a transcript or its labels,
 * so uncertainty is said in a reader's words ("one of the hosts", "spelled here as heard").
 */
const TOOL_WORDS =
  /\b(?:transcri(?:pt|pts|bed|ption|ber)|diari[sz]\w*|speaker labels?|(?:labell?ed|heard) as|as labell?ed)\b/gi;

/** Excerpts of TOOL_WORDS in a body's prose (citations, links and code ignored), at most `max`. */
export function toolWords(bodyMd: string, max = 5): string[] {
  const blank = (m: string) => ' '.repeat(m.length);
  const masked = blankSpans(bodyMd, allCitationSpans(bodyMd))
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(^ {0,3}\1[^\n]*$|(?![\s\S]))/gm, blank)
    .replace(/`[^`\n]*`/g, blank)
    .replace(/[\s\S]+/, (t) => replaceDoubleBrackets(t, blank))
    .replace(/\]\([^)\n]*\)/g, blank);
  const out: string[] = [];
  for (const m of masked.matchAll(TOOL_WORDS)) {
    if (out.length >= max) break;
    out.push(around(bodyMd, m.index));
  }
  return out;
}

/**
 * The [[link]] targets that tag each claim of a block in the graph (graph.ts moments), in claim
 * order. In a short list item (one story, at most STORY_CITATIONS citations) every link of the
 * item; in a longer one, or a table row, the claim's own sentence or cell (and the cells before
 * it); a paragraph with one citation is one claim: its links up to the end of the citation's
 * sentence, so a link in a later sentence (another subject) does not tag it (#434).
 */
export function claimTargets(block: WikiBlock): string[][] {
  const shape = blockKind(block.markdown);
  const several = block.claims.length > 1 || shape === 'row';
  const own = several && !(shape === 'list' && block.claims.length <= STORY_CITATIONS);
  return block.claims.map((c) =>
    own ? c.links : shape === 'paragraph' ? c.linksSoFar : block.links,
  );
}

/** A block whose links may tag citations they are not about (wiki.lint `tagWarnings`). */
export interface TagWarning {
  /** The block's readable text, cut to ~160 characters. */
  excerpt: string;
  /** The block's raw Markdown (cut to ~600 characters): copy from it for a wiki.patch `find`. */
  markdown: string;
  /** The links that tag citations outside their own sentence or cell. */
  links: string[];
  /**
   * `story_spread`: a list item with 2–3 citations is read as one story, so each of its links
   * tags every citation — but these citations are in different sessions or over 5 minutes apart
   * (separate stories: give each its own item, or more than 3 citations). `row_columns`: a table
   * row has cells holding only links before the citation's cell, so those links tag the row's
   * citation (put the citation before such columns, or in the cell it supports).
   */
  reason: 'story_spread' | 'row_columns';
}

const SPREAD_SEC = 300;

/** Blocks of a body whose links likely tag citations they are not about. */
export function tagWarnings(bodyMd: string, pageSessionId?: string | null): TagWarning[] {
  const out: TagWarning[] = [];
  const excerpt = (t: string) => (t.length > 160 ? `${t.slice(0, 159)}…` : t);
  const raw = (t: string) => (t.length > 600 ? `${t.slice(0, 599)}…` : t.trim());
  for (const block of wikiBlocks(bodyMd, pageSessionId)) {
    const shape = blockKind(block.markdown);
    const n = block.claims.length;
    if (shape === 'list' && n >= 2 && n <= STORY_CITATIONS) {
      const cites = block.claims.map((c) => c.citation);
      const starts = cites.map((c) => c.startSec);
      const spread =
        new Set(cites.map((c) => c.sessionId)).size > 1 ||
        Math.max(...starts) - Math.min(...starts) > SPREAD_SEC;
      // One fact with several sources ("… by the [[Network]] [28](…) [29](…) [30](…)"): no words
      // between the citations, so every citation is about the same words. Not a spread story.
      const oneFact = block.claims.slice(1).every((c) => !/[\p{L}\p{N}]/u.test(c.text));
      // Links that a citation gets only from the whole-item rule, not from its own sentence.
      const borrowed = oneFact
        ? []
        : block.links.filter((l) => block.claims.some((c) => !c.links.includes(l)));
      if (spread && borrowed.length)
        out.push({
          excerpt: excerpt(block.text),
          markdown: raw(block.markdown),
          links: borrowed,
          reason: 'story_spread',
        });
    } else if (shape === 'row' && n > 0) {
      const cells = block.markdown
        .trim()
        .replace(/^\||\|$/g, '')
        .split(/(?<!\\)\|/);
      const firstCite = cells.findIndex((c) => wikiCitations(c, pageSessionId).length > 0);
      const linkOnly = cells
        .slice(1, firstCite)
        .filter((c) => wikiLinkTargets(c).length > 0)
        .filter((c) => !/[\p{L}\p{N}]/u.test(c.replace(WIKI_LINK, '')));
      if (firstCite > 1 && linkOnly.length)
        out.push({
          excerpt: excerpt(block.text),
          markdown: raw(block.markdown),
          links: [...new Set(linkOnly.flatMap((c) => wikiLinkTargets(c)))],
          reason: 'row_columns',
        });
    }
  }
  return out;
}

/**
 * The fixed `##` sections of each page kind, in order: what the autologger skills write and
 * what a site extracts by heading (graph.export chunks) — a page's summary, its iconic moments
 * (one verbatim line each, ready to be a clip) and its index. Question pages have none.
 */
export const WIKI_LAYOUT: Readonly<Record<string, readonly string[]>> = {
  session: ['Summary', 'Main stories', 'Iconic moments', 'Also in this episode'],
  person: ['Summary', 'Iconic moments', 'Appearances'],
  topic: ['Summary', 'Iconic moments', 'Appearances'],
  bit: ['Summary', 'Iconic moments', 'Appearances'],
  hub: ['Summary', 'Iconic moments', 'Episode guide'],
};

/** An iconic moment line: `- **Title** — Speaker: "the line" [label](@…)`. */
const ICONIC_LINE =
  /^\s*[-*+]\s+\*\*[^*\n]+\*\*\s+—\s+[^\n]+?:\s+["“][^\n]+["”]\s*\[[^\]\n]*\]\(@[^)\n]+\)\s*$/;
/** An iconic moment's quote, at most (the site shows it over a clip: one to three sentences). */
const ICONIC_QUOTE_MAX = 400;
/** An iconic moment's citation spans the line, at most (a clip, not the story around it). */
const ICONIC_SPAN_SEC = 90;
/** Layout issues listed per page at most. */
const LAYOUT_MAX = 10;

const headingKey = (h: string) => plainText(h, { citations: false }).trim().toLowerCase();

/**
 * Where a page departs from its kind's layout (WIKI_LAYOUT), as readable sentences: a missing or
 * misplaced section, text above Summary that is not a `**Label:**` metadata line, a Summary that
 * cites more than one moment, and Iconic moments items that are not one verbatim line in the form
 * `- **Title** — Speaker: "quote" [cite]` (quote last, so the moment's text is the whole line),
 * or whose quote or cited range is too long for a clip. Review, not errors.
 */
export function layoutIssues(
  bodyMd: string,
  kind: string,
  pageSessionId?: string | null,
  /** The variant's page kinds and their sections (default: AutoLogger's WIKI_LAYOUT). */
  layout: Readonly<Record<string, readonly string[]>> = WIKI_LAYOUT,
): string[] {
  const want = layout[kind];
  if (!want) return [];
  const out: string[] = [];
  const top: string[] = [];
  let fence: string | null = null;
  for (const line of bodyMd.split('\n')) {
    const f = FENCE.exec(line);
    if (f) fence = fence ? (line.trimStart().startsWith(fence) ? null : fence) : f[1]!;
    if (fence) continue;
    const h = HEADING.exec(line);
    if (h && h[1] === '##') top.push(headingKey(h[2]!));
  }
  const keys = want.map((w) => w.toLowerCase());
  for (const w of want) if (!top.includes(w.toLowerCase())) out.push(`missing section "## ${w}"`);
  const order = top.filter((t) => keys.includes(t));
  const expected = keys.filter((k) => order.includes(k));
  if (order.join('|') !== expected.join('|'))
    out.push(`sections out of order: ${want.map((w) => `## ${w}`).join(', ')}`);
  if (top.length && top[0] !== 'summary' && top.includes('summary'))
    out.push('"## Summary" must be the first ## section');
  const blocks = wikiBlocks(bodyMd, pageSessionId);
  const loose = blocks.filter(
    (b) => b.headings.length === 0 && !/^\s*\*\*[^*\n]+:\*\*/.test(b.markdown),
  );
  if (loose.length && top.includes('summary'))
    out.push(`text above "## Summary": ${loose[0]!.text.slice(0, 80)} — move it under Summary`);
  const summaryCites = blocks
    .filter((b) => b.headings[0] && headingKey(b.headings[0]) === 'summary')
    .reduce((n, b) => n + b.citations.length, 0);
  if (summaryCites > 1)
    out.push(
      `"## Summary" cites ${summaryCites} moments: cite at most one (tell the story under its own section)`,
    );
  // Episode guide rows that link a recap but cite nothing (the header row links nothing).
  for (const b of blocks) {
    if (out.length >= LAYOUT_MAX) break;
    if (!b.headings[0] || headingKey(b.headings[0]) !== 'episode guide') continue;
    if (blockKind(b.markdown) === 'row' && b.links.length && !b.citations.length)
      out.push(`Episode guide row without a citation: ${b.text.slice(0, 80)}`);
  }
  const iconic = blocks.filter(
    (b) => b.headings[0] && headingKey(b.headings[0]) === 'iconic moments',
  );
  const items = iconic.filter((b) => blockKind(b.markdown) === 'list');
  if (top.includes('iconic moments') && items.length === 0)
    out.push('"## Iconic moments" has no list items');
  for (const b of items) {
    if (out.length >= LAYOUT_MAX) break;
    const excerpt = b.text.length > 80 ? `${b.text.slice(0, 79)}…` : b.text;
    if (b.citations.length !== 1 || !ICONIC_LINE.test(b.markdown.trim())) {
      out.push(
        `Iconic moments item not in the form - **Title** — Speaker: "quote" [cite]: ${excerpt}`,
      );
      continue;
    }
    const quote = /["“]([^\n]+)["”]/.exec(b.markdown)?.[1] ?? '';
    if (quote.length > ICONIC_QUOTE_MAX)
      out.push(`Iconic moments quote over ${ICONIC_QUOTE_MAX} characters: ${excerpt}`);
    const c = b.citations[0]!;
    if (c.endSec != null && c.endSec - c.startSec > ICONIC_SPAN_SEC)
      out.push(
        `Iconic moments citation spans ${Math.round(c.endSec - c.startSec)} s (at most ${ICONIC_SPAN_SEC}: cite the line): ${excerpt}`,
      );
  }
  return out.slice(0, LAYOUT_MAX);
}

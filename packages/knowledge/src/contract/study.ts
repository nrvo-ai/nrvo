// Study extensions of the wiki, as pure parsing (web-safe): document citations, claims, and the
// app-side checks of skill and agent pages. They are used only when the variant turns them on
// (configureKnowledge `extensions`); AutoLogger leaves them off, and none of these forms parses
// as an AutoLogger citation.

import { parseHeading } from './knowledge.ts';
import { maskCode, normTitle, WIKI_LINK, wikiCitations } from './wikiLinks.ts';

// ── Document citations ───────────────────────────────────────────────────

/**
 * A citation of a passage of a document: `[label](@doc:<docId>#"exact quote")`, optionally with
 * the words around it to tell repeats apart: `[label](@doc:<docId>#"exact" before="…" after="…")`.
 * The quote is a W3C TextQuoteSelector's `exact` (before/after its `prefix`/`suffix`).
 */
export interface DocCitation {
  docId: string;
  exact: string;
  prefix?: string;
  suffix?: string;
  label: string;
  /** Offsets of the whole link in the body. */
  start: number;
  end: number;
}

const DOC_CITATION =
  /\[((?:\\.|[^\\[\]\n])*)\]\(\s*@doc:([A-Za-z0-9_-]{1,64})#"([^"\n]+)"((?:\s+(?:before|after)="[^"\n]*")*)\s*\)/g;
const CONTEXT = /(before|after)="([^"\n]*)"/g;

/** The document citations of a body, in order (repeats kept; links inside code ignored). */
export function docCitations(bodyMd: string): DocCitation[] {
  const out: DocCitation[] = [];
  for (const m of maskCode(bodyMd).matchAll(DOC_CITATION)) {
    const c: DocCitation = {
      docId: m[2]!,
      exact: m[3]!.trim(),
      label: (m[1] ?? '').replace(/\\(.)/g, '$1').trim(),
      start: m.index!,
      end: m.index! + m[0].length,
    };
    for (const [, key, value] of (m[4] ?? '').matchAll(CONTEXT)) {
      if (!value) continue;
      if (key === 'before') c.prefix = value;
      else c.suffix = value;
    }
    out.push(c);
  }
  return out;
}

/** Words in a quote (for the copyright limit). */
export const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;
/** Sentences in a quote: ends of sentences followed by more text, plus one. */
export const sentenceCount = (text: string) =>
  (text.trim().match(/[.!?…]["”’)\]]*\s+(?=\S)/g)?.length ?? 0) + 1;

/** A quote longer than export allows: over 50 words or over 2 sentences. */
export const QUOTE_MAX_WORDS = 50;
export const QUOTE_MAX_SENTENCES = 2;
export const quoteTooLong = (text: string) =>
  wordCount(text) > QUOTE_MAX_WORDS || sentenceCount(text) > QUOTE_MAX_SENTENCES;

/**
 * Verbatim passages of a body over the quote limit: document citation quotes, `>` blockquote
 * runs and text in double quotes (straight or curly). Excerpts, at most 5.
 */
export function longQuotes(bodyMd: string): string[] {
  const out: string[] = [];
  const masked = maskCode(bodyMd);
  for (const c of docCitations(bodyMd)) if (quoteTooLong(c.exact)) out.push(c.exact);
  let run: string[] = [];
  const flush = () => {
    const text = run.join(' ').trim();
    if (text && quoteTooLong(text)) out.push(text);
    run = [];
  };
  for (const line of masked.split('\n')) {
    const q = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (q) run.push(q[1]!);
    else flush();
  }
  flush();
  const prose = masked.replace(DOC_CITATION, ' ');
  for (const m of prose.matchAll(/["“]([^"“”\n]{40,})["”]/g))
    if (quoteTooLong(m[1]!)) out.push(m[1]!);
  return [...new Set(out)].slice(0, 5).map((q) => (q.length > 160 ? `${q.slice(0, 157)}…` : q));
}

// ── Export licenses ──────────────────────────────────────────────────────

/** The SPDX licenses an export can carry (LICENSE text: src/licenses.ts). */
export const EXPORT_LICENSES = ['MIT', 'Apache-2.0', 'BSD-3-Clause', 'ISC', 'CC-BY-4.0'] as const;
export type ExportLicense = (typeof EXPORT_LICENSES)[number];
export const isExportLicense = (v: string): v is ExportLicense =>
  (EXPORT_LICENSES as readonly string[]).includes(v);

// ── Claims ───────────────────────────────────────────────────────────────

export const CLAIM_STATUSES = ['consensus', 'contested', 'superseded'] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

/**
 * One item of a page's `## Claims` section:
 * `- <claim> — status: consensus|contested|superseded; applies: <versions>; checked: <YYYY-MM-DD>;
 * tags: cost, latency; [cite](@doc:…) …` with an optional `{#claim-N}` anchor; without one the
 * anchor is `claim-<position>`.
 */
export interface ParsedClaim {
  anchor: string;
  ord: number;
  text: string;
  status: string;
  applies: string;
  checked: string;
  tags: string[];
  docIds: string[];
  sourceCites: number;
  /** Citations on the item, repeats counted (document and source citations). */
  citations: number;
  /**
   * What is wrong with the item as written (missing status, bad date, no citation, more than
   * MAX_CLAIM_CITATIONS citations, superseded without a `superseded by [[Page#claim-M]]` link…).
   */
  problems: string[];
}

/** More citations than this on one claim is reported by lint and refused by strictCitations. */
export const MAX_CLAIM_CITATIONS = 3;
const SUPERSEDED_BY = /superseded by\s+\[\[[^[\]\n]+#claim-\d+\s*(?:\|[^[\]\n]*)?\]\]/i;

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const ANCHOR = /\{#(claim-\d+)\}/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Where a claim's fields start: the first ` — status:` (an em or en dash, `-` or `--`, with
 * whitespace before it). Linear: a dash literal anchors each try.
 */
function findMeta(line: string): { index: number; length: number } | null {
  const re = /(?:—|–|--?)[ \t]*status[ \t]*:/gi;
  for (let m = re.exec(line); m; m = re.exec(line))
    if (m.index > 0 && /\s/.test(line[m.index - 1]!)) {
      let i = m.index;
      while (i > 0 && /\s/.test(line[i - 1]!)) i--;
      return { index: i, length: m.index + m[0].length - i };
    }
  return null;
}

/** The lines under a `## <name>` section (up to the next `#`/`##` heading), code kept out. */
export function sectionLines(bodyMd: string, name: string): string[] {
  const want = name.toLowerCase();
  const out: string[] = [];
  let inSection = false;
  let fence: string | null = null;
  for (const line of bodyMd.split('\n')) {
    const f = FENCE.exec(line);
    if (f) {
      fence = fence ? (line.trimStart().startsWith(fence) ? null : fence) : f[1]!;
      continue;
    }
    if (fence) continue;
    const h = parseHeading(line);
    if (h && h[1].length <= 2) {
      inSection = h[1] === '##' && h[2].trim().toLowerCase() === want;
      continue;
    }
    if (inSection) out.push(line);
  }
  return out;
}

/** List items of lines (continuation lines joined to their item). */
function listItems(lines: string[]): string[] {
  const items: string[] = [];
  for (const line of lines) {
    const item = /^\s{0,3}[-*+]\s+(.*)$/.exec(line);
    if (item) items.push(item[1]!);
    else if (items.length && /^\s+\S/.test(line)) items[items.length - 1] += ` ${line.trim()}`;
  }
  return items;
}

const stripCitations = (s: string) =>
  s
    .replace(/\[((?:\\.|[^\\[\]\n])*)\]\(\s*@[^)\n]*\)/g, ' ')
    .replace(/\[((?:\\.|[^\\[\]\n])*)\]\(\s*\/sessions\/[^)\n]*\)/g, ' ')
    .replace(/\[@[^\s[\]\\]+\]/g, ' ');

/**
 * The raw Markdown of each `## Claims` item (continuation lines kept), with its anchor numbered
 * as parseClaims numbers it.
 */
export function claimItems(bodyMd: string): { anchor: string; markdown: string }[] {
  const items: string[] = [];
  for (const line of sectionLines(bodyMd, 'Claims')) {
    if (/^\s{0,3}[-*+]\s+/.test(line)) items.push(line);
    else if (items.length && /^\s+\S/.test(line)) items[items.length - 1] += `\n${line}`;
  }
  return items.map((raw, i) => ({
    anchor: ANCHOR.exec(raw)?.[1] ?? `claim-${i + 1}`,
    markdown: raw,
  }));
}

/** The claims of a page body (empty when it has no `## Claims` section). */
export function parseClaims(bodyMd: string, pageSessionId?: string | null): ParsedClaim[] {
  const out: ParsedClaim[] = [];
  const items = listItems(sectionLines(bodyMd, 'Claims'));
  items.forEach((raw, i) => {
    const problems: string[] = [];
    const anchor = ANCHOR.exec(raw)?.[1] ?? `claim-${i + 1}`;
    const line = raw.replace(ANCHOR, ' ');
    const meta = findMeta(line);
    const text = (meta ? line.slice(0, meta.index) : stripCitations(line))
      .replace(/\s+/g, ' ')
      .trim();
    const fields = new Map<string, string>();
    if (meta) {
      const rest = `status:${stripCitations(line.slice(meta.index + meta.length))}`;
      for (const part of rest.split(';')) {
        const p = part.trim();
        const kv = /^([a-z]+)[ \t]*:/i.exec(p);
        if (kv) fields.set(kv[1]!.toLowerCase(), p.slice(kv[0].length).trim());
      }
    } else problems.push('no "— status: …" after the claim');
    const status = (fields.get('status') ?? '').toLowerCase();
    if (meta && !(CLAIM_STATUSES as readonly string[]).includes(status))
      problems.push(`status must be ${CLAIM_STATUSES.join(', ')}`);
    const checked = fields.get('checked') ?? '';
    if (meta && !ISO_DATE.test(checked)) problems.push('checked must be a date, YYYY-MM-DD');
    const docCites = docCitations(raw);
    const docIds = [...new Set(docCites.map((c) => c.docId))];
    const sourceCites = wikiCitations(raw, pageSessionId).length;
    const citations = docCites.length + sourceCites;
    if (!docIds.length && !sourceCites) problems.push('no citation');
    if (citations > MAX_CLAIM_CITATIONS)
      problems.push(
        `${citations} citations: keep the ${MAX_CLAIM_CITATIONS} strongest (more make the claim hard to check)`,
      );
    if (status === 'superseded' && !SUPERSEDED_BY.test(line))
      problems.push('superseded with no "superseded by [[Page#claim-M]]" link to what replaced it');
    // Its figures must come from what it quotes (recording citations carry no quote: skipped).
    if (docCites.length && !sourceCites)
      for (const n of claimNumbersNotQuoted(
        text,
        docCites.map((c) => c.exact),
      ))
        problems.push(`number "${n}" is in none of its quotes`);
    out.push({
      anchor,
      ord: i + 1,
      text,
      status,
      applies: fields.get('applies') ?? '',
      checked,
      tags: (fields.get('tags') ?? '')
        .split(/[,\s]+/)
        .map((t) => t.toLowerCase())
        .filter(Boolean),
      docIds,
      sourceCites,
      citations,
      problems,
    });
  });
  const seen = new Set<string>();
  for (const c of out) {
    if (seen.has(c.anchor)) c.problems.push(`duplicate anchor ${c.anchor}`);
    seen.add(c.anchor);
  }
  return out;
}

/**
 * `## Claims` items carrying more than MAX_CLAIM_CITATIONS citations (wiki.upsert / wiki.patch
 * `strictCitations` refuses them), each with its anchor, text and citation count.
 */
export function crowdedClaims(
  bodyMd: string,
  pageSessionId?: string | null,
): { anchor: string; text: string; citations: number }[] {
  return parseClaims(bodyMd, pageSessionId)
    .filter((c) => c.citations > MAX_CLAIM_CITATIONS)
    .map((c) => ({ anchor: c.anchor, text: c.text, citations: c.citations }));
}

// ── Numbers in a claim ───────────────────────────────────────────────────

const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
/**
 * A figure in claim text: optional currency, a number, then a percent sign, "N of M" /
 * "N out of M" / "N/M", or a short suffix (10x, 5k, 70B, 200ms; "529s" reads as a word).
 * Numbers glued to letters, hyphens, dashes, dots or slashes (GPT-4o, claude-3-5-sonnet-20241022,
 * v2.1, 1.2.3, the ends of a range such as 40-60% or 40–60%) are not figures.
 */
const CLAIM_NUMBER = new RegExp(
  String.raw`(?<![\w.\-–—/@#$€£:])([$€£]\s?)?(${NUM})(?:\s*(%|\s(?:per\s?cent|percent)\b)|\s+(?:of|out of)\s+(${NUM})\b|\/(${NUM})\b)?(x|k|ms|bn|m|b)?(?:\s+(thousand|million|billion)\b)?(?![\w\-–—]|\.\d)`,
  'gi',
);
const SMALL_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
];
const TENS_WORDS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALES: Record<string, number> = {
  thousand: 1e3,
  million: 1e6,
  billion: 1e9,
  k: 1e3,
  m: 1e6,
  b: 1e9,
  bn: 1e9,
};
/** Fractions in words, as a share and as a percentage. */
const FRACTIONS: Record<string, number[]> = {
  half: [0.5, 50],
  third: [1 / 3, 100 / 3],
  thirds: [2 / 3, 200 / 3],
  quarter: [0.25, 25],
};
const MONTHS =
  /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/i;
/** Lower-case product names a version number follows ("gpt 4", "python 3.12"). */
const PRODUCT_WORDS =
  /^(?:gpt|llama|claude|gemini|mistral|opus|sonnet|haiku|python|node|ios|android|version|v|ver|release|rfc|iso|pep)$/i;
const numValue = (s: string) => Number(s.replace(/,/g, ''));

/**
 * The numbers a quote holds: digits (commas dropped), a number with a scale ("1.2 million",
 * "3 billion", "5k": both 1.2 and 1,200,000), number words ("forty", "twenty-five", "two
 * hundred", "a thousand") and fractions ("half" = 0.5 and 50, "a third", "a quarter").
 */
function quoteNumbers(quote: string): number[] {
  const out: number[] = [];
  for (const m of quote.matchAll(new RegExp(NUM, 'g'))) out.push(numValue(m[0]));
  for (const m of quote.matchAll(
    new RegExp(String.raw`(${NUM})\s*(thousand|million|billion|bn|k|m|b)\b`, 'gi'),
  ))
    out.push(numValue(m[1]!) * SCALES[m[2]!.toLowerCase()]!);
  let total = 0;
  let cur: number | null = null;
  const flush = () => {
    if (cur !== null || total) out.push(total + (cur ?? 0));
    total = 0;
    cur = null;
  };
  for (const w of quote.toLowerCase().match(/[a-z]+/g) ?? []) {
    const small = SMALL_WORDS.indexOf(w);
    const tens = TENS_WORDS.indexOf(w);
    if (small >= 0 || tens >= 0) {
      const v = small >= 0 ? small : (tens + 2) * 10;
      out.push(v);
      cur = (cur ?? 0) + v;
    } else if (w === 'hundred') cur = (cur ?? 1) * 100;
    else if (w === 'thousand' || w === 'million' || w === 'billion') {
      total += (cur ?? 1) * SCALES[w]!;
      cur = 0;
    } else if (w === 'and' && (cur !== null || total)) continue;
    else {
      flush();
      if (FRACTIONS[w]) out.push(...FRACTIONS[w]);
    }
  }
  flush();
  return out;
}

/** Whether a quote's number states a claim's: equal, or equal once rounded as the claim writes it. */
function sameNumber(claim: number, quoted: number): boolean {
  if (claim === quoted) return true;
  const decimals = String(claim).split('.')[1]?.length ?? 0;
  return Math.abs(Number(quoted.toFixed(decimals)) - claim) < 1e-9;
}

/**
 * The figures of a claim's text that appear in none of its quotes, as written: percentages,
 * money, "N of M" (both in one quote; "3 of 39", "3 out of 39" and "3/39" alike), decimals and
 * integers of two or more digits. Tolerant (false negatives over false positives): 1,200 = 1200;
 * 40% = 40 percent = forty percent = 40.0%; 1,200,000 = 1.2 million; 20x = twenty times; 33% = a
 * third. Left out: single-digit integers, citations, [[links]], `code`, URLs, ranges (40-60%),
 * dates (March 2025, 12 Dec), N/M that is not a count ratio (24/7, 3/10, 1/2025), numbers glued
 * to letters or hyphens (GPT-4o, claude-3-5-sonnet-20241022) and a number right after a
 * capitalised word mid-sentence ("Claude 3.5") or a product word ("gpt 4", "python 3.12").
 */
export function claimNumbersNotQuoted(text: string, quotes: string[]): string[] {
  const clean = stripCitations(text)
    .replace(/\[\[[^\]\n]*\]\]/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\]\([^)\n]*\)/g, ']')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(ANCHOR, ' ');
  const lists = quotes.map(quoteNumbers);
  const out: string[] = [];
  for (const m of clean.matchAll(CLAIM_NUMBER)) {
    const [whole, currency, num, percent, of, slash, suffix, scaleWord] = m;
    const n = num!;
    if (slash) {
      // Only a ratio of counts: not 24/7, a date (3/10, 12/31) or a year (1/2025).
      const [a, b] = [numValue(n), numValue(slash)];
      if (a > b || b === 7 || b <= 31 || (b >= 1900 && b <= 2100) || n.includes('.')) continue;
    }
    const pairWith = of ?? slash;
    const decimal = n.includes('.');
    const digits = n.replace(/[,.]/g, '').length;
    const scale = SCALES[(scaleWord ?? suffix ?? '').toLowerCase()];
    if (!currency && !percent && !pairWith && !decimal && !scale && digits < 2) continue;
    const before = clean.slice(0, m.index);
    const after = clean.slice(m.index! + whole.length);
    const prev = /([A-Za-z][\w-]*)\.?\s+$/.exec(before);
    const next = /^\s+([A-Za-z]+)/.exec(after)?.[1];
    // Dates: a month name next to the number.
    const month = (w: string | undefined) => !!w && MONTHS.test(w) && w !== 'may';
    if (month(prev?.[1]) || month(next)) continue;
    if (!currency && !percent && !pairWith && prev) {
      // A version after a product name: "Claude 3.5" mid-sentence, "gpt 4", "python 3.12".
      const sentenceStart = /(^|[.!?:;]\s+)$/.test(before.slice(0, prev.index));
      if (PRODUCT_WORDS.test(prev[1]!)) continue;
      if (/^[A-Z]/.test(prev[1]!) && !sentenceStart) continue;
    }
    const value = numValue(n);
    const alternatives = [[value, ...(pairWith ? [numValue(pairWith)] : [])]];
    if (scale) alternatives.push([value * scale]);
    const stated = lists.some((list) =>
      alternatives.some((want) => want.every((v) => list.some((q) => sameNumber(v, q)))),
    );
    if (stated) continue;
    const shown = whole.trim();
    if (!out.includes(shown)) out.push(shown);
  }
  return out;
}

// ── Publishers ───────────────────────────────────────────────────────────

/**
 * Two-label public suffixes and hosting platforms: a registrable domain under them has three
 * labels (each subdomain is its own publisher). Any `co|com|org|net|ac|gov|edu.<cc>` counts too.
 */
const TWO_LABEL_SUFFIXES = new Set([
  'github.io',
  'gitlab.io',
  'pages.dev',
  'vercel.app',
  'netlify.app',
  'herokuapp.com',
  'substack.com',
  'blogspot.com',
  'wordpress.com',
  'readthedocs.io',
  'notion.site',
  'hashnode.dev',
  'ghost.io',
]);
/**
 * Hosts where the publisher is an account (the first path segment), with the sections of the
 * host that are not accounts: github.com/anthropics is one publisher, huggingface.co/papers
 * is not. `minSegments`: how deep a path must be to name an account's work.
 */
const HOSTS_BY_ACCOUNT: Record<
  string,
  { reserved: Set<string>; minSegments: number; at?: boolean }
> = {
  'github.com': {
    reserved: new Set(['topics', 'collections', 'marketplace', 'features', 'sponsors', 'orgs']),
    minSegments: 1,
  },
  'gitlab.com': { reserved: new Set(['explore', 'groups', 'help']), minSegments: 1 },
  'huggingface.co': {
    reserved: new Set([
      'papers',
      'blog',
      'docs',
      'spaces',
      'datasets',
      'models',
      'learn',
      'posts',
      'collections',
      'organizations',
      'tasks',
    ]),
    minSegments: 2,
  },
  // Only @user accounts: other first segments are publications with many authors.
  'medium.com': { reserved: new Set(), minSegments: 2, at: true },
  'x.com': { reserved: new Set(['i', 'search', 'hashtag', 'home']), minSegments: 1 },
  'twitter.com': { reserved: new Set(['i', 'search', 'hashtag', 'home']), minSegments: 1 },
  'dev.to': { reserved: new Set(['t', 'search']), minSegments: 2 },
};
/** Hosts of independent works (papers, videos, posts, answers, articles): never one publisher. */
const HOSTS_OF_OTHERS = new Set([
  'arxiv.org',
  'doi.org',
  'openreview.net',
  'aclanthology.org',
  'semanticscholar.org',
  'youtube.com',
  'youtu.be',
  'ycombinator.com',
  'reddit.com',
  'stackoverflow.com',
  'stackexchange.com',
  'lesswrong.com',
  'alignmentforum.org',
  'wikipedia.org',
]);

/**
 * Who published a URL, for the evidence rule: its registrable domain — the last two labels of
 * the host, or three under a two-label public suffix (co.uk, com.au, any co|com|org|net|ac|gov|
 * edu.<cc>) or a hosting platform (github.io, substack.com, vercel.app, notion.site …) — so
 * docs.strongdm.com and strongdm.com/blog are one publisher. On account hosts (github.com,
 * huggingface.co, medium.com @users, x.com …) the account is part of it (github.com/anthropics);
 * their sections (huggingface.co/papers, /blog …) are no one's. Null (each document stands
 * alone) for hosts of independent works (arxiv.org, doi.org, youtube.com, stackoverflow.com,
 * *.stackexchange.com, lesswrong.com, alignmentforum.org, wikipedia.org …), IP addresses and
 * anything that does not parse.
 */
export function publisherOf(url: string | null | undefined): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':')) return null;
  const labels = host.split('.');
  const two = labels.slice(-2).join('.');
  const ccSecond =
    labels.length > 2 &&
    /^[a-z]{2}$/.test(labels.at(-1)!) &&
    ['co', 'com', 'org', 'net', 'ac', 'gov', 'edu'].includes(labels.at(-2)!);
  const domain =
    (TWO_LABEL_SUFFIXES.has(two) && labels.length > 2) || ccSecond
      ? labels.slice(-3).join('.')
      : two;
  if (HOSTS_OF_OTHERS.has(domain)) return null;
  const byAccount = HOSTS_BY_ACCOUNT[domain];
  if (byAccount) {
    const segments = u.pathname.split('/').filter(Boolean);
    const account = segments[0]?.toLowerCase();
    if (
      !account ||
      segments.length < byAccount.minSegments ||
      byAccount.reserved.has(account) ||
      (byAccount.at && !account.startsWith('@'))
    )
      return null;
    return `${domain}/${account}`;
  }
  return domain;
}

// ── Source pages ─────────────────────────────────────────────────────────

/** The URL on a source page's `**Document:** [<title>](<url>)` metadata line, or null. */
export function sourceDocumentUrl(bodyMd: string): string | null {
  return /\*\*Document:\*\*\s*\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?\s*\)/.exec(bodyMd)?.[1] ?? null;
}

/** A URL in a comparable form: no scheme, www., fragment or trailing slash; host lower-cased. */
export function comparableUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return url.trim().replace(/#.*$/, '').replace(/\/+$/, '');
  }
}

/**
 * The claims a source page's `## Contradicts` section contradicts: the [[Page#claim-N]] links of
 * its list items only (links in prose there, such as "None found. … complements [[…]]", don't
 * count), leaving out items marked "(qualifies)" or "(partial)": those narrow a claim without
 * contradicting it.
 */
export function contradictedClaims(bodyMd: string): ClaimRef[] {
  return listItems(sectionLines(bodyMd, 'Contradicts'))
    .filter((item) => !/\((?:qualifies|partial)\)/i.test(item))
    .flatMap((item) => claimRefs(item));
}

// ── Theme pages ──────────────────────────────────────────────────────────

/** How many key claims a theme page lists, at least and at most. */
export const THEME_KEY_CLAIMS = { min: 5, max: 12 } as const;

/**
 * A theme page's layout problem with its `## Key claims` list (fewer than 5 or more than 12
 * items), or null (none, or no such section: layout reports the missing section).
 */
export function themeKeyClaimsIssue(bodyMd: string): string | null {
  if (!/^##[ \t]+Key claims[ \t]*#*[ \t]*$/im.test(maskCode(bodyMd))) return null;
  // Top-level items, bulleted or numbered (1. / 1)); indented lines continue an item.
  const n = sectionLines(bodyMd, 'Key claims').filter((l) =>
    /^\s{0,1}(?:[-*+]|\d{1,9}[.)])\s+/.test(l),
  ).length;
  if (n >= THEME_KEY_CLAIMS.min && n <= THEME_KEY_CLAIMS.max) return null;
  return `"## Key claims" has ${n} item${n === 1 ? '' : 's'}: list ${THEME_KEY_CLAIMS.min}–${THEME_KEY_CLAIMS.max} (the most central claims; merge or drop the rest)`;
}

/** A `[[Page#claim-N]]` link: the page as written and the claim anchor. */
export interface ClaimRef {
  target: string;
  anchor: string;
}

/** The claim links of some text, in order. */
export function claimRefs(text: string): ClaimRef[] {
  const out: ClaimRef[] = [];
  for (const m of text.matchAll(WIKI_LINK)) {
    const parts = /^(.*?)#(claim-\d+)\s*$/.exec(m[1] ?? '');
    if (parts?.[1]?.trim()) out.push({ target: parts[1].trim(), anchor: parts[2]! });
  }
  return out;
}

/** A link target without its `#fragment` (`Page#claim-3` → `Page`). */
export const withoutFragment = (target: string) => target.replace(/#[^#]*$/, '').trim() || target;

/** The parent theme a sub-theme names on its `**Parent:** [[…]]` line, trimmed; null without one. */
export function themeParentTitle(bodyMd: string): string | null {
  return /^\*\*Parent:\*\*\s*\[\[([^[\]|#\n]+)/m.exec(bodyMd)?.[1]?.trim() ?? null;
}

/**
 * The pages a theme page covers: the distinct link targets under its `## Pages` section, as
 * written (a `#fragment` dropped), in order.
 */
export function themePageTargets(bodyMd: string): string[] {
  const seen = new Map<string, string>();
  for (const m of sectionLines(bodyMd, 'Pages').join('\n').matchAll(WIKI_LINK)) {
    const t = withoutFragment((m[1] ?? '').trim());
    if (t && !seen.has(normTitle(t))) seen.set(normTitle(t), t);
  }
  return [...seen.values()];
}

// ── Skill and agent pages ───────────────────────────────────────────────

/** The fixed sections of skill and agent pages (the only `##` sections allowed). */
export const SKILL_SECTIONS = ['Instructions', 'Evals', 'Security review', 'Versions', 'Notes'];
/** Sections whose lines need no claim link (everything else exported does). */
const UNTRACED_SECTIONS = new Set(['evals', 'security review', 'versions', 'notes']);

/** Where the frontmatter block ends (0 when there is none). */
function frontmatterEnd(bodyMd: string): number {
  if (!bodyMd.startsWith('---\n')) return 0;
  const close = bodyMd.indexOf('\n---', 3);
  if (close < 0) return 0;
  const after = close + 4;
  if (after < bodyMd.length && bodyMd[after] !== '\n') return 0;
  return Math.min(after + 1, bodyMd.length);
}

/**
 * Frontmatter `key: value` fields, keys lower-cased: a scalar value is one item as written; YAML
 * `- item` lines under a key are its items. Null without a frontmatter block.
 */
export function frontmatter(bodyMd: string): Map<string, string[]> | null {
  const body = bodyMd.replace(/^﻿/, '');
  const end = frontmatterEnd(body);
  if (!end) return null;
  const out = new Map<string, string[]>();
  let key: string | null = null;
  for (const line of body.slice(4, end).split('\n')) {
    if (line.startsWith('---')) break;
    const colon = line.indexOf(':');
    if (colon > 0 && /^[A-Za-z][\w-]*$/.test(line.slice(0, colon).trimEnd())) {
      key = line.slice(0, colon).trimEnd().toLowerCase();
      const value = line.slice(colon + 1).trim();
      out.set(key, value ? [value] : []);
      continue;
    }
    const t = line.trim();
    if (key && /^\s/.test(line) && t.startsWith('- ')) out.get(key)!.push(t.slice(2).trim());
  }
  return out;
}

const unquote = (s: string) => s.trim().replace(/^["']/, '').replace(/["']$/, '');

/**
 * A tool list as Claude Code reads it: comma- and/or whitespace-separated, a `[…]` YAML flow list
 * too, keeping parenthesised arguments together (`Bash(git status:*)`, `Bash(npm run test)`).
 */
export function splitTools(values: string[]): string[] {
  const out: string[] = [];
  for (const raw of values) {
    let s = raw.trim();
    if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
    let depth = 0;
    let cur = '';
    for (const ch of s) {
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      if (depth === 0 && (ch === ',' || /\s/.test(ch))) {
        if (unquote(cur)) out.push(unquote(cur));
        cur = '';
      } else cur += ch;
    }
    if (unquote(cur)) out.push(unquote(cur));
  }
  return out;
}

/** Tools that write files or run commands, or a wildcard: they need a justification. */
export function riskyTool(tool: string): boolean {
  const open = tool.indexOf('(');
  const name = (open >= 0 ? tool.slice(0, open) : tool).trim();
  const pattern = open >= 0 && tool.endsWith(')') ? tool.slice(open + 1, -1).trim() : undefined;
  // A wildcard tool name (`*`, `mcp__*`) or a pattern that allows everything (`Bash(*)`).
  if (name.includes('*') || pattern === '*' || pattern === ':*' || pattern === '') return true;
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) return true;
  // Bash without a command pattern runs anything; `Bash(npm test:*)` is narrow.
  return name === 'Bash' && pattern === undefined;
}

/**
 * Frontmatter keys that only name or describe; any other key (hooks, mcpServers, permissionMode,
 * …) can widen what a skill or agent does and needs a justification.
 */
const PLAIN_KEYS = new Set([
  'name',
  'description',
  'allowed-tools',
  'tools',
  'disallowed-tools',
  'disallowedtools',
  'model',
  'color',
  'version',
  'license',
  'argument-hint',
  'when_to_use',
]);

/** What a skill page's checks know about a claim it cites (null: no such page or claim). */
export interface CitedClaim {
  status: string;
  tags: string[];
  /** Under-sourced as wiki.lint counts it (no primary/reputable source, fewer than two community). */
  weak?: boolean;
}

/**
 * The evidence rule of a claim, over the trust tiers of its cited documents (null: no evidence):
 * a primary or reputable document, or two community sources. `publishers` (same order as
 * docTrust; publisherOf of each document's URL) makes community documents of one publisher
 * count as one source; `samePublisher` names it when that is what leaves the claim weak.
 */
export function claimSupport(
  docTrust: (string | null | undefined)[],
  sourceCites: number,
  publishers?: (string | null | undefined)[],
): { trusted: number; community: number; weak: boolean; samePublisher: string | null } {
  const trusted = docTrust.filter((t) => t === 'primary' || t === 'reputable').length;
  const communityDocs = docTrust.flatMap((t, i) => (t === 'community' ? [i] : []));
  const seen = new Set<string>();
  let community = sourceCites;
  for (const i of communityDocs) {
    const p = publishers?.[i];
    if (p && seen.has(p)) continue;
    if (p) seen.add(p);
    community++;
  }
  const weak = !trusted && community < 2;
  const samePublisher = weak && communityDocs.length > 1 && seen.size === 1 ? [...seen][0]! : null;
  return { trusted, community, weak, samePublisher };
}

export interface SkillIssue {
  gate: 'traceability' | 'versions' | 'privilege' | 'copyright' | 'cost';
  message: string;
}

/**
 * Whether text ends with a `[[Page#claim-N]]` (or `[[Page#claim-N|label]]`) link, trailing
 * spaces and `.,;:)` allowed after it. Linear: no backtracking pattern over the whole line.
 */
export function endsWithClaimLink(text: string): boolean {
  let end = text.length;
  while (end > 0 && ' \t.,;:)'.includes(text[end - 1]!)) end--;
  if (end < 4 || text[end - 1] !== ']' || text[end - 2] !== ']') return false;
  const open = text.lastIndexOf('[[', end - 2);
  if (open < 0) return false;
  const inner = text.slice(open + 2, end - 2);
  if (inner.includes('[') || inner.includes(']')) return false;
  const bar = inner.indexOf('|');
  const target = bar >= 0 ? inner.slice(0, bar) : inner;
  return /#claim-\d+\s*$/.test(target);
}

/** One stretch of a skill body that must end with a claim link, and where it is. */
interface Traced {
  text: string;
  where: string;
}

/**
 * Walk a skill/agent body (after its frontmatter): what must be traced (instructions, text before
 * the first heading, unknown sections, headings other than the fixed `##` sections), code blocks
 * outside the untraced sections, and structural problems.
 */
function walkSkill(bodyMd: string): { traced: Traced[]; problems: string[] } {
  const body = bodyMd.slice(frontmatterEnd(bodyMd));
  const traced: Traced[] = [];
  const problems: string[] = [];
  let section = '(before the first heading)';
  let untraced = false;
  let fence: string | null = null;
  let fenceWhere = '';
  let afterFence = false;
  let item: Traced | null = null;
  const lines = body.split('\n');
  for (const line of lines) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && line.trimStart().startsWith(fence)) {
        fence = null;
        afterFence = !untraced;
      }
      continue;
    }
    if (afterFence) {
      afterFence = false;
      if (!claimRefs(line).length)
        problems.push(
          `code block in ${fenceWhere} is not traced: put a [[Page#claim-N]] link on the line right after it`,
        );
    }
    if (f) {
      fence = f[1]!;
      fenceWhere = section;
      item = null;
      continue;
    }
    const h = parseHeading(line);
    if (h) {
      item = null;
      if (h[1] === '##') {
        const name = h[2].toLowerCase();
        if (!SKILL_SECTIONS.some((s) => s.toLowerCase() === name))
          problems.push(
            `unknown section "## ${h[2]}": a skill page has only ${SKILL_SECTIONS.map((s) => `## ${s}`).join(', ')}`,
          );
        section = `## ${h[2]}`;
        untraced = UNTRACED_SECTIONS.has(name);
        continue;
      }
      if (!untraced) traced.push({ text: h[2], where: `heading "${h[1]} ${h[2]}"` });
      continue;
    }
    if (untraced) continue;
    if (!line.trim()) {
      item = null;
      continue;
    }
    const li = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/.exec(line);
    if (li) {
      item = { text: line.slice(li[0].length).trim(), where: section };
      traced.push(item);
    } else if (item && /^\s/.test(line)) item.text += ` ${line.trim()}`;
    else {
      item = { text: line.trim(), where: section };
      traced.push(item);
    }
  }
  if (fence) problems.push(`unclosed code block in ${fenceWhere}`);
  if (afterFence)
    problems.push(
      `code block in ${fenceWhere} is not traced: put a [[Page#claim-N]] link on the line right after it`,
    );
  return { traced, problems };
}

/** Instruction lines of a skill page: the `## Instructions` items and paragraph lines. */
export function instructionLines(bodyMd: string): string[] {
  return walkSkill(bodyMd)
    .traced.filter((t) => t.where.toLowerCase() === '## instructions')
    .map((t) => t.text);
}

/**
 * The app-side checks of a skill or agent page body (export runs them again):
 * traceability (every exported line outside ## Evals, ## Security review, ## Versions and
 * ## Notes — instructions, text before the first heading, other headings — ends with a
 * [[Page#claim-N]] link to a live claim that is not superseded or weak, and every contested
 * claim it cites is named in ## Notes with its link; code blocks there are followed by a claim
 * link; no other ## sections), versions (a non-empty ## Versions section), privilege
 * (tools listed explicitly in frontmatter; risky tools and any frontmatter key beyond name,
 * description, tools, model and the like — hooks, mcpServers, permissionMode… — justified in
 * ## Security review with a claim link), copyright (no quote over 50 words or 2 sentences) and
 * cost (a ## Notes mention of cost / latency when a cited claim is tagged so). `claim(target,
 * anchor)` looks up a cited claim.
 */
export function skillIssues(
  bodyMd: string,
  kind: 'skill' | 'agent',
  claim: (target: string, anchor: string) => CitedClaim | null,
  /** The page a `[[target]]` names (by default its normalized title; the server resolves aliases). */
  pageKey: (target: string) => string = normTitle,
): SkillIssue[] {
  const out: SkillIssue[] = [];
  const cited: CitedClaim[] = [];
  const contested = new Map<string, ClaimRef>();
  const { traced, problems } = walkSkill(bodyMd);
  for (const p of problems) out.push({ gate: 'traceability', message: p });
  if (!traced.some((t) => t.where.toLowerCase() === '## instructions'))
    out.push({ gate: 'traceability', message: 'no instructions under "## Instructions"' });
  for (const t of traced) {
    const short = t.text.length > 80 ? `${t.text.slice(0, 77)}…` : t.text;
    if (!endsWithClaimLink(t.text)) {
      out.push({ gate: 'traceability', message: `${t.where}: cites no claim: ${short}` });
      continue;
    }
    for (const ref of claimRefs(t.text)) {
      const c = claim(ref.target, ref.anchor);
      if (!c)
        out.push({
          gate: 'traceability',
          message: `[[${ref.target}#${ref.anchor}]] names no claim`,
        });
      else if (c.status === 'superseded')
        out.push({
          gate: 'traceability',
          message: `[[${ref.target}#${ref.anchor}]] is superseded: ${short}`,
        });
      else {
        if (c.weak)
          out.push({
            gate: 'traceability',
            message: `[[${ref.target}#${ref.anchor}]] is weak (needs a primary or reputable source, or two community ones): ${short}`,
          });
        cited.push(c);
        if (c.status === 'contested') contested.set(`${pageKey(ref.target)}#${ref.anchor}`, ref);
      }
    }
  }
  // A contested claim is named in ## Notes (with its [[Page#claim-N]] link), saying how the skill
  // handles the disagreement.
  const notesLines = sectionLines(bodyMd, 'Notes');
  const named = new Set(
    claimRefs(notesLines.join('\n')).map((r) => `${pageKey(r.target)}#${r.anchor}`),
  );
  for (const [key, ref] of contested)
    if (!named.has(key))
      out.push({
        gate: 'traceability',
        message: `[[${ref.target}#${ref.anchor}]] is contested: name it under "## Notes" (with that link) and say how the skill handles the disagreement`,
      });
  const versions = sectionLines(bodyMd, 'Versions').filter((l) => l.trim());
  if (!versions.length)
    out.push({
      gate: 'versions',
      message: 'no "## Versions": name the models, SDKs and APIs it targets',
    });
  const fm = frontmatter(bodyMd);
  const toolsKey = kind === 'skill' ? 'allowed-tools' : 'tools';
  const review = sectionLines(bodyMd, 'Security review');
  const justified = (word: string) =>
    review.some((l) => l.toLowerCase().includes(word.toLowerCase()) && claimRefs(l).length > 0);
  if (!fm) out.push({ gate: 'privilege', message: 'no frontmatter (--- name, description … ---)' });
  else {
    for (const key of ['name', 'description'])
      if (!fm.get(key)?.length)
        out.push({ gate: 'privilege', message: `frontmatter has no ${key}` });
    const tools = splitTools(fm.get(toolsKey) ?? []);
    if (!tools.length)
      out.push({
        gate: 'privilege',
        message: `frontmatter must list ${toolsKey} explicitly (least privilege)`,
      });
    for (const tool of tools.filter(riskyTool)) {
      const open = tool.indexOf('(');
      if (!justified((open >= 0 ? tool.slice(0, open) : tool).trim()))
        out.push({
          gate: 'privilege',
          message: `${tool} writes or runs anything: justify it under "## Security review" with a claim link`,
        });
    }
    for (const key of fm.keys())
      if (!PLAIN_KEYS.has(key) && !justified(key))
        out.push({
          gate: 'privilege',
          message: `frontmatter "${key}" can widen what it does: justify it under "## Security review" with a claim link, or remove it`,
        });
  }
  for (const q of longQuotes(bodyMd))
    out.push({ gate: 'copyright', message: `quote over 50 words or 2 sentences: ${q}` });
  const notes = notesLines.join(' ').toLowerCase();
  for (const tag of ['cost', 'latency'])
    if (cited.some((c) => c.tags.includes(tag)) && !notes.includes(tag))
      out.push({
        gate: 'cost',
        message: `a cited claim is tagged ${tag}: say what it means for ${tag} under "## Notes"`,
      });
  return out;
}

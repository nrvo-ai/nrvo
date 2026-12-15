// The Workers copy of ../anchors.ts: the same matching, with a snapshot's text read from its
// parts (snapshotText).
//
// Quote anchors: how a citation points at a passage of a document so it survives a re-fetch.
//
// A selector is a W3C TextQuoteSelector (`exact`, with a little `prefix` / `suffix` context)
// plus the section path and snapshot it was made on. Finding it in a snapshot's text:
//
// 1. exact: the quote occurs (whitespace, case of nothing, and curly/straight quotes normalized);
//    several occurrences are told apart by how well their surroundings match prefix/suffix,
//    preferring the selector's section on a tie;
// 2. fuzzy: no exact occurrence — the window of words closest to the quote (kernel `distance`
//    over normalized tokens, at most FUZZY_MAX_DISTANCE: about a third of the words changed),
//    searched in the section first, then the whole text, starting from the quote's rarest words;
// 3. otherwise gone.
//
// Pure functions here (findQuote, makeSelector); resolveQuote / reanchor wrap them with the
// database (snapshot text and sections).

import { type DbOrTx, distance, normTokens } from '@nrvo/kernel';
import { asc, eq } from 'drizzle-orm';
import { basePath } from '../sections.ts';
import { snapshotText } from './documents.ts';
import { docSections } from './schema.ts';

export interface QuoteSelector {
  type?: 'TextQuoteSelector';
  exact: string;
  prefix?: string;
  suffix?: string;
  /** The section the quote was in when made ("2.1", "p3", a part of a long section "2.1~2"). */
  sectionPath?: string | null;
  /** The snapshot it was made on. */
  snapshotId?: string;
}

export interface QuoteMatch {
  start: number;
  end: number;
  /** The text now at that range. */
  exact: string;
  method: 'exact' | 'fuzzy';
  /** 1 for an exact match with matching context; fuzzy: 1 − word distance. */
  score: number;
  /** Several equally good exact occurrences: the first was taken. */
  ambiguous: boolean;
}

export const FUZZY_MAX_DISTANCE = 0.35;
export const CONTEXT_CHARS = 32;

const canonChar = (c: string): string => {
  if (/\s/.test(c)) return ' ';
  if ('‘’‚‛′'.includes(c)) return "'";
  if ('“”„‟″'.includes(c)) return '"';
  if ('‐‑‒–—―'.includes(c)) return '-';
  return c;
};

/** Text with whitespace runs collapsed and quotes/dashes unified, and where each char came from. */
function canon(text: string): { s: string; map: number[] } {
  let s = '';
  const map: number[] = [];
  let lastSpace = true;
  for (let i = 0; i < text.length; i++) {
    const c = canonChar(text[i]!);
    if (c === ' ') {
      if (lastSpace) continue;
      lastSpace = true;
    } else lastSpace = false;
    s += c;
    map.push(i);
  }
  if (s.endsWith(' ')) {
    s = s.slice(0, -1);
    map.pop();
  }
  map.push(text.length);
  return { s, map };
}

const canonStr = (t: string) => canon(t).s.trim();

/** Length of the common suffix of a and b, over the longer of the two (0…1). */
function suffixSim(a: string, b: string): number {
  if (!b) return 1;
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n / b.length;
}
function prefixSim(a: string, b: string): number {
  if (!b) return 1;
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n / b.length;
}

interface Tok {
  t: string;
  start: number;
  end: number;
}

function tokenize(text: string, from = 0, to = text.length): Tok[] {
  const out: Tok[] = [];
  const re = /\S+/g;
  re.lastIndex = from;
  for (let m = re.exec(text); m && m.index < to; m = re.exec(text)) {
    const n = normTokens(m[0])[0];
    if (n) out.push({ t: n, start: m.index, end: m.index + m[0].length });
  }
  return out;
}

function fuzzy(
  text: string,
  quote: string[],
  range: [number, number],
): { start: number; end: number; d: number } | null {
  const toks = tokenize(text, range[0], range[1]);
  if (!quote.length || !toks.length) return null;
  const counts = new Map<string, number>();
  for (const k of toks) counts.set(k.t, (counts.get(k.t) ?? 0) + 1);
  // Anchor on the quote's rarest words that occur at all.
  const anchors = quote
    .map((t, qi) => ({ qi, n: counts.get(t) ?? 0 }))
    .filter((a) => a.n > 0)
    .sort((a, b) => a.n - b.n)
    .slice(0, 3);
  const starts = new Set<number>();
  for (const a of anchors)
    for (const [i, k] of toks.entries()) if (k.t === quote[a.qi]) starts.add(i - a.qi);
  let best: { s: number; len: number; d: number } | null = null;
  const slack = Math.max(2, Math.ceil(quote.length * FUZZY_MAX_DISTANCE));
  for (const s0 of starts) {
    for (let s = s0 - slack; s <= s0 + slack; s++) {
      if (s < 0) continue;
      for (let len = quote.length - slack; len <= quote.length + slack; len++) {
        if (len < 1 || s + len > toks.length) continue;
        const win = toks.slice(s, s + len);
        const d = distance(
          win.map((w) => w.t),
          quote,
        );
        if (!best || d < best.d || (d === best.d && len > best.len)) best = { s, len, d };
      }
    }
  }
  if (!best || best.d > FUZZY_MAX_DISTANCE) return null;
  // Distance is normalized by length, so a window that drops the quote's edge words can score
  // better than the whole passage: extend to the quote's first/last word when it is close by.
  let s = best.s;
  let e = best.s + best.len - 1;
  const first = quote[0];
  const last = quote[quote.length - 1];
  for (let k = 1; k <= slack && toks[s]!.t !== first; k++)
    if (toks[best.s - k]?.t === first) s = best.s - k;
  for (let k = 1; k <= slack && toks[e]!.t !== last; k++)
    if (toks[best.s + best.len - 1 + k]?.t === last) {
      e = best.s + best.len - 1 + k;
      break;
    }
  return { start: toks[s]!.start, end: toks[e]!.end, d: best.d };
}

/**
 * Find a quote in `text`. `section` is the character range of the selector's section in this
 * text (preferred on ties, searched first when fuzzy).
 */
export function findQuote(
  text: string,
  selector: QuoteSelector,
  section: [number, number] | null = null,
): QuoteMatch | null {
  const exact = canonStr(selector.exact);
  if (!exact) return null;
  const { s, map } = canon(text);
  const hits: number[] = [];
  for (let i = s.indexOf(exact); i >= 0; i = s.indexOf(exact, i + 1)) hits.push(i);
  if (hits.length) {
    const pre = canonStr(selector.prefix ?? '');
    const suf = canonStr(selector.suffix ?? '');
    const scored = hits.map((i) => {
      const before = s.slice(Math.max(0, i - pre.length - 1), i).trimEnd();
      const after = s.slice(i + exact.length, i + exact.length + suf.length + 1).trimStart();
      const ctx = (suffixSim(before, pre) + prefixSim(after, suf)) / 2;
      const start = map[i]!;
      const inSection = section && start >= section[0] && start < section[1] ? 0.01 : 0;
      return { i, score: ctx + inSection };
    });
    scored.sort((a, b) => b.score - a.score || a.i - b.i);
    const top = scored[0]!;
    const ambiguous = scored.length > 1 && scored[1]!.score === top.score;
    const start = map[top.i]!;
    const end = map[top.i + exact.length - 1]! + 1;
    return {
      start,
      end,
      exact: text.slice(start, end),
      method: 'exact',
      score: Math.min(1, top.score),
      ambiguous,
    };
  }
  const quote = normTokens(selector.exact);
  const found =
    (section ? fuzzy(text, quote, section) : null) ?? fuzzy(text, quote, [0, text.length]);
  if (!found) return null;
  return {
    start: found.start,
    end: found.end,
    exact: text.slice(found.start, found.end),
    method: 'fuzzy',
    score: 1 - found.d,
    ambiguous: false,
  };
}

export interface SectionRange {
  path: string;
  start: number;
  end: number;
}

/** The section containing a character offset (the last one starting at or before it). */
export function sectionAt(sections: SectionRange[], offset: number): SectionRange | null {
  let hit: SectionRange | null = null;
  for (const sec of sections) if (sec.start <= offset) hit = sec;
  return hit && offset < hit.end ? hit : (hit ?? null);
}

/** A selector for text[start, end) of a snapshot, with context and section. */
export function makeSelector(
  text: string,
  start: number,
  end: number,
  sections: SectionRange[],
  snapshotId?: string,
): QuoteSelector {
  return {
    type: 'TextQuoteSelector',
    exact: text.slice(start, end),
    prefix: text.slice(Math.max(0, start - CONTEXT_CHARS), start),
    suffix: text.slice(end, end + CONTEXT_CHARS),
    sectionPath: sectionAt(sections, start)?.path ?? null,
    ...(snapshotId ? { snapshotId } : {}),
  };
}

export interface ResolvedQuote extends QuoteMatch {
  snapshotId: string;
  sectionPath: string | null;
  /** A fresh selector for where the quote is now. */
  selector: QuoteSelector;
}

async function loadSnapshot(db: DbOrTx, snapshotId: string) {
  // The Workers copy: the text is in parts (documents.ts snapshotText).
  const text = await snapshotText(db, snapshotId);
  if (text === null) return null;
  const snap = { text };
  const sections = await db
    .select({ path: docSections.path, start: docSections.start, end: docSections.end })
    .from(docSections)
    .where(eq(docSections.snapshotId, snapshotId))
    .orderBy(asc(docSections.ordinal));
  return { text: snap.text, sections };
}

/** Find a selector's quote in a snapshot; null when the snapshot has no text or the quote is gone. */
export async function resolveQuote(
  db: DbOrTx,
  snapshotId: string,
  selector: QuoteSelector,
): Promise<ResolvedQuote | null> {
  const snap = await loadSnapshot(db, snapshotId);
  if (!snap) return null;
  // The cited section with all its parts (a long section is split into "2.1", "2.1~2"…).
  const base = selector.sectionPath ? basePath(selector.sectionPath) : null;
  const parts = base ? snap.sections.filter((s) => basePath(s.path) === base) : [];
  const range: [number, number] | null = parts.length
    ? [Math.min(...parts.map((s) => s.start)), Math.max(...parts.map((s) => s.end))]
    : null;
  const match = findQuote(snap.text, selector, range);
  if (!match) return null;
  const fresh = makeSelector(snap.text, match.start, match.end, snap.sections, snapshotId);
  return { ...match, snapshotId, sectionPath: fresh.sectionPath ?? null, selector: fresh };
}

export type ReanchorStatus = 'same' | 'moved' | 'changed' | 'gone';

/**
 * Carry a selector onto a newer snapshot: `same` (exact, same section), `moved` (exact elsewhere),
 * `changed` (only a fuzzy match: the wording changed — a citation should be re-checked) or
 * `gone` (selector unchanged, no match).
 */
export async function reanchor(
  db: DbOrTx,
  selector: QuoteSelector,
  newSnapshotId: string,
): Promise<{ status: ReanchorStatus; selector: QuoteSelector; match: ResolvedQuote | null }> {
  const match = await resolveQuote(db, newSnapshotId, selector);
  if (!match) return { status: 'gone', selector, match: null };
  const status: ReanchorStatus =
    match.method === 'fuzzy'
      ? 'changed'
      : // Parts of one section ("2.1", "2.1~2") count as the same section.
        basePath(match.sectionPath ?? '') ===
          basePath(selector.sectionPath ?? match.sectionPath ?? '')
        ? 'same'
        : 'moved';
  return { status, selector: match.selector, match };
}

// Pure text helpers of the wiki ops, shared by the Postgres ops (ops/wiki.ts) and the Workers
// copy (workers/): citation labels and ranges, wiki.patch's find/replace, and the limits both
// apply. No database and no kernel: each copy throws its own errors.

import {
  claimItems,
  plainText,
  sectionExcerpt,
  setCitationLabels,
  type WikiCitation,
  type WikiCitationProblem,
  type WikiListItem,
  type WikiPage,
  type WikiSavedCitations,
} from './contract/index.ts';

type WikiListLine = NonNullable<WikiListItem['lines']>[number];

/** Slack for rounding when a citation's range is compared with the session's audio end. */
export const AUDIO_END_SLACK_SEC = 1;

/** A citation `to` at most this far past its session's audio end is clamped to the end on save. */
export const CLAMP_PAST_END_SEC = 5;

/** `H:MM:SS` or `M:SS`, fraction allowed (the web shows a citation's range as HH:MM:SS). */
export const TIMECODE = String.raw`(?:\d{1,2}:[0-5]\d|\d{1,3}):[0-5]\d(?:\.\d+)?`;
/**
 * An episode before a label's timecode, as agents write on pages citing several sessions:
 * "17 51:40", "Ep 17 51:40", "HH 28 1:02:10", "#28 1:02:10", "Ep 28, 1:02:10",
 * "YBT 28 · 1:12:27", "YMH-886 51:40" (#434). At most two tokens — a show code (letters first,
 * or like "2B1C") and one ending in the episode number (up to 4 digits) — so words before a
 * clock time ("Tom at 5:30") are not read as one. A label like "June 12 5:30" still is: its clock
 * then follows the cited range, as every labelled timecode does.
 */
export const EPISODE_PREFIX = String.raw`(?:(?:[A-Za-z#][A-Za-z0-9_.#-]{0,11}|\d[A-Za-z][A-Za-z0-9]{0,6})\s)?[A-Za-z#_.-]{0,8}\d{1,4}(?:\s*[·•|,–—-]\s*|\s+)`;
/**
 * A label that starts with a timecode or timecode range, optionally after an episode:
 * "01:01:01", "[1:01:01–1:02:00] …", "Ep 17 51:40".
 */
export const TIMECODE_LABEL = new RegExp(
  String.raw`^\[?(?:${EPISODE_PREFIX})?(${TIMECODE})(?:\s*[–—-]\s*(${TIMECODE}))?(?![\d:.])`,
);
export const timecodeSec = (tc: string) =>
  tc.split(':').reduce((sec, part) => sec * 60 + Number(part), 0);

/**
 * True when a citation's label starts with a timecode that is not its range (more than a second
 * off `t`, or off `to` for a range label), e.g. [00:01:01](…?t=3661.5): the chip plays the right
 * range, but the Markdown misleads anyone reading the source or an export.
 */
export function labelMismatch(c: WikiCitation): boolean {
  const m = TIMECODE_LABEL.exec(c.label);
  if (!m) return false;
  if (Math.abs(timecodeSec(m[1]!) - c.startSec) > 1) return true;
  return m[2] != null && c.endSec != null && Math.abs(timecodeSec(m[2]) - c.endSec) > 1;
}

/** `sec` as a timecode shaped like `like` (H:MM:SS, HH:MM:SS, M:SS or MM:SS), fraction dropped. */
export function timecodeLike(sec: number, like: string): string {
  const s = Math.floor(sec);
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  const parts = like.split(':');
  if (parts.length === 3 || s >= 3600)
    return `${pad(Math.floor(s / 3600), parts.length === 3 ? parts[0]!.length : 2)}:${pad(Math.floor(s / 60) % 60, 2)}:${pad(s % 60, 2)}`;
  return `${pad(Math.floor(s / 60), parts[0]!.length)}:${pad(s % 60, 2)}`;
}

/** A written label's leading timecode (or range), as TIMECODE_LABEL reads it but on raw Markdown. */
export const WRITTEN_TIMECODE_LABEL = new RegExp(
  String.raw`^((?:\\?\[)?(?:${EPISODE_PREFIX})?)(${TIMECODE})(?:(\s*[–—-]\s*)(${TIMECODE}))?(?![\d:.])`,
);

/**
 * A body about to be saved with the leading timecode of every label_mismatch citation rewritten to
 * its range (the start, and the end for a range label), keeping the rest of the label and the
 * timecode's shape; and the citations so changed. Agents often label a citation with a rounded or
 * neighbouring time; the range is what plays, so the label follows it.
 */
export function relabelCitations(
  bodyMd: string,
  pageSessionId: string | null,
): { bodyMd: string; relabeled: WikiSavedCitations['relabeledCitations'] } {
  const relabeled: WikiSavedCitations['relabeledCitations'] = [];
  const body = setCitationLabels(
    bodyMd,
    (c, written) => {
      if (!labelMismatch(c)) return undefined;
      const m = WRITTEN_TIMECODE_LABEL.exec(written);
      if (!m) return undefined;
      const start = timecodeLike(c.startSec, m[2]!);
      const end =
        m[4] !== undefined && c.endSec != null ? `${m[3]}${timecodeLike(c.endSec, m[4])}` : '';
      const next = `${m[1] ?? ''}${start}${end}${written.slice(m[0].length)}`;
      const entry = { ...c, label: next.replace(/\\(.)/g, '$1').trim(), sentLabel: c.label };
      const key = JSON.stringify(entry);
      if (!relabeled.some((r) => JSON.stringify(r) === key)) relabeled.push(entry);
      return next;
    },
    pageSessionId,
  );
  return { bodyMd: body, relabeled };
}

/**
 * What is wrong with one citation, given its session's audio end from sessionAudioEnds (undefined:
 * not a session the page may cite). The session must be in a show of the page's team that the
 * actor can read (any other session counts as unknown, revealing nothing about it), `to` must be after `t`, the range must end within the
 * session's audio (sessions without measured audio are not range-checked), and a label that
 * starts with a timecode must match the range.
 */
export function citationProblem(
  c: WikiCitation,
  end: number | null | undefined,
): WikiCitationProblem | null {
  if (end === undefined) return 'unknown_session';
  if (c.endSec != null && c.endSec <= c.startSec) return 'bad_range';
  if (end != null && (c.endSec ?? c.startSec) > end + AUDIO_END_SLACK_SEC) return 'past_end';
  if (labelMismatch(c)) return 'label_mismatch';
  return null;
}

/** wiki.lint unheardLinks: seconds around a cited range that still count as heard. */
export const HEARD_PAD_SEC = 20;
/** unheardLinks items wiki.lint lists at most (counts.unheardLinks has them all). */
export const UNHEARD_LIST_MAX = 40;
/** Citations wiki.lint checks for unheardLinks at most. */
export const UNHEARD_MAX_CHECKS = 5000;
/** …and the range of a citation without `to`. */
export const HEARD_OPEN_SEC = 60;
/** Name words too common to show that a page's subject is heard. */
export const NAME_STOP = new Set(
  'the and for with from show podcast episode part his her our your their bit topic guy girl man woman mom dad'.split(
    ' ',
  ),
);
/** Words of a page's title and aliases that show it is talked about (3+ letters, not common). */
export const nameWords = (names: string[]) =>
  new Set(
    names
      .flatMap((n) => n.toLowerCase().split(/[^\p{L}\p{N}]+/u))
      .filter((w) => w.length >= 3 && !NAME_STOP.has(w)),
  );

/** Aliases a page may have (as the wiki.upsert / wiki.patch input allows). */
export const MAX_ALIASES = 50;

/** Count non-overlapping occurrences of `find` in `text`. */
export function occurrences(text: string, find: string): number {
  return positionsOf(text, find).length;
}

/** Where `find` occurs in `text` (non-overlapping, left to right). */
export function positionsOf(text: string, find: string): number[] {
  const out: number[] = [];
  for (let i = text.indexOf(find); i !== -1; i = text.indexOf(find, i + find.length)) out.push(i);
  return out;
}

/** [[links]] and Markdown links / citations `[label](target)` of a body. */
export const LINKISH = /\[\[[^[\]\n]*\]\]|!?\[(?:\\.|[^\\[\]\n])*\]\([^)\n]*\)/g;

/**
 * wiki.patch `all: true` (#428): replace every occurrence of `find` except those strictly inside a
 * [[link]] or the label of a link/citation, so linking every mention of a name
 * never rewrites "[[You Be Trippin' w/ Ari Shaffir]]". An occurrence that covers a link's own
 * brackets (find "[[Old]]") is replaced. Returns the new body and how many were replaced/skipped.
 */
export function replaceOutsideLinks(body: string, find: string, replace: string) {
  // A [[link]] whole; a Markdown link or citation only its [label]: targets stay editable
  // (e.g. moving every `t=3661&to=3700` of a citation at once).
  const spans = [...body.matchAll(LINKISH)].map((m) =>
    m[0].startsWith('[[')
      ? ([m.index, m.index + m[0].length] as const)
      : ([m.index, m.index + m[0].lastIndexOf('](') + 1] as const),
  );
  const inside = (i: number) => spans.some(([from, to]) => i > from && i + find.length < to);
  let out = '';
  let last = 0;
  let replaced = 0;
  let skipped = 0;
  for (const i of positionsOf(body, find)) {
    if (inside(i)) {
      skipped++;
      continue;
    }
    out += body.slice(last, i) + replace;
    last = i + find.length;
    replaced++;
  }
  return { body: out + body.slice(last), replaced, skipped };
}

/** The same hub line in JavaScript. */
export const HUB_LINE = /^\*\*Hub:\*\*\s*\[\[([^[\]|#\n]+)/m;
/** The title a page's `**Hub:** [[…]]` line names, trimmed; null without one. */
export const hubLineTitle = (bodyMd: string): string | null =>
  HUB_LINE.exec(bodyMd)?.[1]?.trim() ?? null;

/** `<show code>-<episode>`, e.g. `HH-28`: a session named by its show's code and episode number. */
export const EPISODE_REF = /^([A-Za-z0-9]{1,16})-([0-9]{1,6})$/;

/**
 * A metadata line, which a summary skips like a heading (#430): it starts with a bold label,
 * e.g. `**Show:** Your Mom's House · **Host:** …` or `- **Date:** 2024-03-01`.
 */
export const METADATA_LINE = /^\s*(?:[-*+]\s+)?(\*\*|__)[^*_\n]{1,40}?(?::\1|\1\s*:)/;

/** First paragraph of a body, skipping headings, capped at 400 characters. */
export function firstParagraph(bodyMd: string): string {
  for (const block of bodyMd.split(/\n\s*\n/)) {
    const text = block
      .split('\n')
      .filter(
        (l) => !/^\s*#/.test(l) && !METADATA_LINE.test(l) && !/^\s*(?:-{3,}|\*{3,})\s*$/.test(l),
      )
      .join(' ')
      .replace(/<!--[\s\S]*?-->/g, '')
      .trim();
    if (text) return text.length > 400 ? `${text.slice(0, 399)}…` : text;
  }
  return '';
}

/** At most this many backlinks are listed on a page; backlinkCount has the full number. */
export const BACKLINK_LIMIT = 50;

/**
 * wiki.get `section` / `claims`: the page with bodyMd cut down to that part, and `partial` saying
 * what it holds. A heading that matches nothing (or several) and claims the page doesn't have are
 * bad_request naming what the page has, so the agent can ask again.
 */
export function pageExcerpt(
  page: WikiPage,
  want: { section?: string; claims?: string[] },
): { page: WikiPage } | { error: string } {
  const body = page.bodyMd;
  if (want.section) {
    const ex = sectionExcerpt(body, want.section);
    if (ex.trail === null) {
      const list = ex.matches.slice(0, 40).join('; ');
      // Several headings with the very same trail: no section argument tells them apart.
      const twins = new Set(ex.matches).size < ex.matches.length;
      return {
        error:
          ex.ambiguous && twins
            ? `“${page.title}” has several headings “${ex.matches[0]}” with the same trail; read the page without section, or find the lines with wiki_list find.`
            : ex.ambiguous
              ? `“${want.section}” matches several headings on “${page.title}”: ${list}. Pass the whole trail (headings joined by " > ").`
              : ex.matches.length
                ? `“${page.title}” has no heading “${want.section}”. Its headings: ${list}${ex.matches.length > 40 ? '…' : ''}.`
                : `“${page.title}” has no headings; read it without section.`,
      };
    }
    return {
      page: {
        ...page,
        bodyMd: ex.markdown,
        partial: { section: ex.trail.join(' > '), bodyChars: body.length },
      },
    };
  }
  if (want.claims) {
    const items = claimItems(body);
    const byAnchor = new Map(items.map((c) => [c.anchor, c.markdown]));
    const found = [...new Set(want.claims)].filter((a) => byAnchor.has(a));
    const missing = [...new Set(want.claims)].filter((a) => !byAnchor.has(a));
    if (!found.length)
      return {
        error: items.length
          ? `“${page.title}” has no ${missing.join(', ')}; its claims are ${items[0]!.anchor} to ${items.at(-1)!.anchor} (${items.length}).`
          : `“${page.title}” has no ## Claims section.`,
      };
    return {
      page: {
        ...page,
        bodyMd: found.map((a) => byAnchor.get(a)!).join('\n'),
        partial: {
          claims: found,
          ...(missing.length ? { missingClaims: missing } : {}),
          bodyChars: body.length,
        },
      },
    };
  }
  return { page };
}

/** wiki.list `find`: raw lines returned per page, and the longest kept of a line. */
export const FIND_LINES_MAX = 10;
export const FIND_LINE_MAX_CHARS = 2000;

const normLine = (t: string) => t.replace(/\s+/g, ' ').toLowerCase();

/** The longest word of a wiki.list `find` (lower-cased): it must be in a matching raw body. */
export const longestWord = (find: string): string =>
  normLine(find)
    .split(/[^\p{L}\p{N}]+/u)
    .sort((a, b) => b.length - a.length)[0] ?? '';

/**
 * wiki.list `find` (#428): the lines of a body holding `find` (case-insensitive) in their raw
 * Markdown or their readable text, as raw Markdown, at most FIND_LINES_MAX.
 */
export function matchingLines(bodyMd: string, find: string): WikiListLine[] {
  const q = normLine(find);
  const lines: WikiListLine[] = [];
  for (const [i, line] of bodyMd.split('\n').entries()) {
    if (lines.length >= FIND_LINES_MAX) break;
    if (
      normLine(line).includes(q) ||
      normLine(plainText(line)).includes(q) ||
      normLine(plainText(line, { citations: false })).includes(q)
    )
      lines.push({
        line: i + 1,
        markdown:
          line.length > FIND_LINE_MAX_CHARS ? `${line.slice(0, FIND_LINE_MAX_CHARS)}…` : line,
      });
  }
  return lines;
}

/** wiki.list include "body": a page of bodies stops before passing this many characters. */
export const LIST_BODY_MAX_CHARS = 40_000;

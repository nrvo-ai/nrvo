// The transcript.* op definitions, not registered: `ops/transcript.ts` registers them under these
// names (AutoLogger), and a variant with its own vocabulary may wrap them in ops of its own
// (Study's recordings.* transcript ops call `run` with the recording as the source). The
// transcript core is in ./*.ts; everything outside the module goes through the host.

import {
  badRequest,
  type Ctx,
  conflict,
  newId,
  notFound,
  type Surface,
  snapshot,
  users,
} from '@nrvo/kernel-pg';
import { and, asc, eq, gt, gte, ilike, inArray, lt, lte, or, type SQL, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { secondsToClock } from './clock.ts';
import { transcriptsHost } from './config.ts';
import {
  keyTermsChars,
  MAX_KEY_TERMS,
  MAX_KEY_TERMS_TOTAL_CHARS,
  MAX_TRANSCRIPT_RULES,
  SUSPECT_LONG_SEC,
  SUSPECT_QUESTION_WORDS,
  SUSPECT_TURN_REASONS,
  TRANSCRIPT_REPLACE_LIST_LIMIT,
  type TranscriptEditInfo,
  type TranscriptFindLine,
  type TranscriptLine,
  type TranscriptReplaceChange,
  type TranscriptReplaceResult,
  type TranscriptRule,
  type TranscriptWord,
} from './contract/index.ts';
import type {
  TranscriptCompactOpOutputs,
  TranscriptOpOutputs,
  transcriptOpInputs,
} from './contract/ops.ts';
import { flatLanes, mid, normTokens, type RWord, tokens, wordsIn } from './core.ts';
import { EditWriter, speakerTarget } from './edits.ts';
import { inSources, labelled } from './find.ts';
import type { SourceRef } from './host.ts';
import { lockLiveTranscript } from './lock.ts';
import { ensureMigrated } from './migrateV2.ts';
import {
  loadEdits,
  parseRunKey,
  resolvedWords,
  resolveTranscript,
  speakerResolver,
} from './resolve.ts';
import { checkRules, ruleCounts, ruleSql, runRules } from './rules.ts';
import { activateRun, activeRun, appendRun, insertRun, linesToRun } from './runs.ts';
import {
  sessionSpeakers,
  speakers,
  speakerVoiceprints,
  sttRuns,
  type transcriptEdits,
  transcriptTurns as ts,
} from './schema.ts';
import { parseTranscript } from './transcriptImport.ts';
import { iso, toTranscriptTurn } from './turns.ts';
import { enrollVoices, eraseRunVoices, voiceprintSnapshot } from './voiceprints.ts';

/** A transcript op's name, parsed input and result, from the module's own contract. */
export type TranscriptOpName = keyof typeof transcriptOpInputs;
export type TranscriptOpParsed<K extends TranscriptOpName> = z.output<
  (typeof transcriptOpInputs)[K]
>;
export type TranscriptOpResult<K extends TranscriptOpName> =
  K extends keyof TranscriptCompactOpOutputs
    ? TranscriptOpOutputs[K] | TranscriptCompactOpOutputs[K]
    : TranscriptOpOutputs[K];

/** An op definition as the kernel's defineOp takes it, typed by the module's contract. */
export interface TranscriptOpDef<K extends TranscriptOpName> {
  name: K;
  description: string;
  kind: 'read' | 'write';
  surfaces: readonly Surface[];
  run(ctx: Ctx, input: TranscriptOpParsed<K>): Promise<TranscriptOpResult<K>>;
}

const transcriptOp = <K extends TranscriptOpName>(def: TranscriptOpDef<K>) => def;

const host = transcriptsHost;
const requireSource = (...a: Parameters<ReturnType<typeof host>['requireSource']>) =>
  host().requireSource(...a);

/** A turn's start as an edit ref: "@183.4". */
export const refOf = (sec: number) => `@${sec.toFixed(1)}`;

function rangeWhere(sessionId: string, fromSec?: number, toSec?: number) {
  return and(
    eq(ts.sessionId, sessionId),
    fromSec !== undefined ? gte(ts.endSec, fromSec) : undefined,
    toSec !== undefined ? lte(ts.startSec, toSec) : undefined,
  );
}

/**
 * Turns that START in [fromSec, toSec): the paging rule of the read ops (get, text, find), so
 * consecutive windows never return the same turn twice.
 */
function startWhere(sessionId: string, fromSec?: number, toSec?: number) {
  return and(
    eq(ts.sessionId, sessionId),
    fromSec !== undefined ? gte(ts.startSec, fromSec) : undefined,
    toSec !== undefined ? lt(ts.startSec, toSec) : undefined,
  );
}

/** Tell the session's clients to refetch the transcript. */
export function publishTranscript(ctx: Ctx, sessionId: string) {
  host().publishTranscript(ctx, sessionId);
}

export const transcriptGetOp = transcriptOp({
  name: 'transcript.get',
  description:
    'Transcript speaker turns with word timings (and per-word confidence `c` where the transcriber gave one). Times are seconds from session start. Optional fromSec/toSec select the turns that START in [fromSec, toSec) (the same rule as transcript.text and transcript.find). Turns are derived from the transcription and its edits and are rebuilt after every edit, so do not keep their ids: address text by time (transcript.edit). Prefer transcript.text for reading.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { sessionId, fromSec, toSec }) {
    await requireSource(ctx, sessionId, 'read');
    await ensureMigrated(ctx.db, sessionId);
    const rows = await ctx.db
      .select()
      .from(ts)
      .where(startWhere(sessionId, fromSec, toSec))
      .orderBy(asc(ts.startSec), asc(ts.lane));
    return rows.map(toTranscriptTurn);
  },
});

type TextRow = {
  startSec: number;
  endSec: number;
  speaker: string;
  text: string;
  words: TranscriptWord[];
};

/** A turn's printed start, `123.4`, or with `ends` its range, `123.4–130.0`. */
const at = (r: TextRow, ends: boolean) =>
  ends ? `${r.startSec.toFixed(1)}–${r.endSec.toFixed(1)}` : r.startSec.toFixed(1);

const SENTENCE_END = /[.?!…]["'”’)\]]*$/;

/** A word as printed: ⟨word?⟩ when its confidence is under `markBelow`. */
const shown = (w: TranscriptWord, markBelow?: number) =>
  markBelow !== undefined && w.c !== undefined && w.c < markBelow ? `⟨${w.w}?⟩` : w.w;

const turnText = (r: TextRow, markBelow?: number) =>
  markBelow !== undefined && r.words.length
    ? r.words.map((w) => shown(w, markBelow)).join(' ')
    : r.text;

/** One line per turn: `[HH:MM:SS @123.4s] Speaker: text`. */
function linesText(rows: TextRow[], ends = false, markBelow?: number): string {
  return rows
    .map(
      (r) =>
        `[${secondsToClock(r.startSec)} @${at(r, ends)}s] ${r.speaker || 'Speaker'}: ${turnText(r, markBelow)}`,
    )
    .join('\n');
}

/**
 * One paragraph per run of consecutive turns by the same speaker: `@123.4 Speaker: text text`,
 * with an inline `[@183.4]` stamp at the first turn or sentence start `stampEverySec` or more
 * after the last stamp (0: at every sentence).
 */
function compactText(
  rows: TextRow[],
  stampEverySec: number,
  ends = false,
  markBelow?: number,
): string {
  const out: string[] = [];
  let line = '';
  let speaker: string | undefined;
  let stampSec = 0;
  // With ends, a paragraph whose last turn was printed without its range closes with its end.
  let open: TextRow | undefined;
  const close = () => (ends && open ? ` [–@${open.endSec.toFixed(1)}]` : '');
  /** The turn's text with stamps at sentence starts that are due. */
  const body = (r: TextRow) => {
    if (!r.words.length) return turnText(r, markBelow);
    const parts: string[] = [];
    r.words.forEach((w, i) => {
      if (i > 0 && SENTENCE_END.test(r.words[i - 1]!.w) && w.s - stampSec >= stampEverySec) {
        stampSec = w.s;
        parts.push(`[@${w.s.toFixed(1)}]`);
      }
      parts.push(shown(w, markBelow));
    });
    return parts.join(' ');
  };
  for (const r of rows) {
    if (r.speaker !== speaker) {
      if (speaker !== undefined) out.push(line + close());
      speaker = r.speaker;
      stampSec = r.startSec;
      line = `@${at(r, ends)} ${r.speaker || 'Speaker'}: ${body(r)}`;
      open = undefined;
    } else if (r.startSec - stampSec >= stampEverySec) {
      stampSec = r.startSec;
      line += ` [@${at(r, ends)}] ${body(r)}`;
      open = undefined;
    } else {
      line += ` ${body(r)}`;
      open = r;
    }
  }
  if (speaker !== undefined) out.push(line + close());
  return out.join('\n');
}

export const transcriptTextOp = transcriptOp({
  name: 'transcript.text',
  description:
    'The transcript as text for reading. Default `format: "lines"`: one speaker turn per line, `[HH:MM:SS @123.4s] Speaker: text`. ' +
    '`format: "compact"` is much shorter (use it to read long sessions): consecutive turns by the same speaker are merged into one paragraph `@123.4 Speaker: text text ...`, with an inline `[@183.4]` stamp at the first turn or sentence start `stampEverySec` (default 60) or more after the previous stamp. ' +
    '`stampEverySec: 0` stamps every sentence start (`... text. [@183.4] Next sentence. [@185.2] ...`) — still far shorter than lines. Use it, in one read, when you need exact start times for topics, events or wiki citations; the default 60 is enough to skim. ' +
    'The @seconds values are what atSec / startSec fields in events.create and topics.create expect, and the start of a citation range. ' +
    'Every printed @seconds value is also a place for transcript_edit: pass it as `at` ("@183.4") and the edit works on the turn holding that moment — so to read and fix a transcript in one pass, read it with `format: "compact", stampEverySec: 0` and edit by those stamps. ' +
    '`markBelow: 0.6` marks words the transcriber was unsure of as `⟨word?⟩` (only where it gave confidences): check those first when proofreading; transcript_review kind "lowConfidence" lists just the turns that have them. ' +
    'Turns marked provisional come from a near-live transcription and are replaced when the recording is transcribed in full. ' +
    'Paging: fromSec/toSec (seconds from session start) select the turns that START in [fromSec, toSec), so consecutive pages (0-1500, 1500-3000, ...) never repeat a line. A page also stops before its text passes `maxChars` (default 40000, about 10k tokens; at a turn start): `nextFromSec` is then the start of the first turn left out — call again with fromSec = nextFromSec (same toSec) to read on; it is null when the range was read in full (that is the end of the range, not of the session: with toSec, `afterToSec` { fromSec, segments } says what is left after it — fromSec null and 0 segments at the end of the transcript). ' +
    '`ranges: [{ fromSec, toSec }, …]` (up to 20; instead of fromSec/toSec) reads several separate stretches in one call, e.g. to check every range you are about to cite: one block per range, headed `## <fromSec>–<toSec>`, with every turn that overlaps the range (so a long turn that starts before it is included), widened by `contextSec` (default 0) on both sides. Each range may span at most 1800 s. Blocks stop before the text passes maxChars; `rangesRead` says how many ranges, from the first, the page holds — call again with the rest (when the first range alone is too long, the page holds its first turns, rangesRead is 0 and nextFromSec says where to read on with fromSec/toSec). ' +
    '`ends: true` prints each printed turn start with its end, `@183.4–191.2` (lines: `[HH:MM:SS @183.4–191.2s]`; compact: turn stamps `[@183.4–191.2]`, and a paragraph closes with ` [–@191.2]`), so a citation `to` can be the end of a turn instead of a guess. ' +
    'Returns `{ text, segments, chars, nextFromSec, totalSegments, durationSec, transcriptStatus, afterToSec?, rangesRead? }`: segments (turns) and chars describe this page; totalSegments and durationSec (end of the last turn) describe the whole session, so the first call tells you how to page; transcriptStatus is as in sessions.get. Over MCP the text comes first, then the numbers as JSON. ' +
    'When the page has no turns, the MCP text says why instead: "(transcript is empty: no speech detected)" when transcription finished (status done) but found no speech, e.g. a music-only video — final, do not wait or retranscribe; "(no transcript yet: …)" while it is pending or there is no audio yet; "(no transcript: transcription failed …)" when it failed; "(no segments start in this range …)" for an empty fromSec/toSec page of a non-empty transcript.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(
    ctx,
    {
      sessionId,
      fromSec,
      toSec,
      ranges,
      contextSec,
      format,
      stampEverySec,
      ends,
      markBelow,
      maxChars,
    },
  ) {
    await requireSource(ctx, sessionId, 'read');
    await ensureMigrated(ctx.db, sessionId);
    const columns = {
      id: ts.id,
      startSec: ts.startSec,
      endSec: ts.endSec,
      speaker: ts.speaker,
      text: ts.text,
      words: ts.words,
    };
    const [whole] = await ctx.db
      .select({
        totalSegments: sql<number>`count(*)::int`,
        durationSec: sql<number>`coalesce(max(${ts.endSec}), 0)::float8`,
      })
      .from(ts)
      .where(eq(ts.sessionId, sessionId));
    const counts = {
      totalSegments: whole?.totalSegments ?? 0,
      durationSec: Math.round((whole?.durationSec ?? 0) * 10) / 10,
      transcriptStatus: await host().sourceStatus(ctx, sessionId),
    };
    const renderRows = (list: TextRow[]) =>
      format === 'compact'
        ? compactText(list, stampEverySec, ends, markBelow)
        : linesText(list, ends, markBelow);
    if (ranges) {
      // One block per range: the segments overlapping it (widened by contextSec), whole blocks
      // until maxChars (at least one).
      const wide = ranges.map((r) => ({
        fromSec: Math.max(0, r.fromSec - contextSec),
        toSec: r.toSec + contextSec,
      }));
      const all = await ctx.db
        .select(columns)
        .from(ts)
        .where(
          and(
            eq(ts.sessionId, sessionId),
            or(...wide.map((r) => and(gt(ts.endSec, r.fromSec), lt(ts.startSec, r.toSec)))),
          ),
        )
        .orderBy(asc(ts.startSec), asc(ts.id));
      const blocks: string[] = [];
      let chars = 0;
      let segmentCount = 0;
      const head = (i: number) => `## ${ranges[i]!.fromSec}–${ranges[i]!.toSec}\n`;
      for (const [i, r] of wide.entries()) {
        const list = all.filter((s) => s.endSec > r.fromSec && s.startSec < r.toSec);
        const block = `${head(i)}${list.length ? renderRows(list) : '(no turns in this range)'}`;
        if (blocks.length && chars + block.length + 2 > maxChars) break;
        if (!blocks.length && block.length > maxChars) {
          // The first range alone is too long: its first segments that fit (at least one), and
          // where to read on with fromSec / toSec.
          let n = 1;
          while (
            n < list.length &&
            head(0).length + renderRows(list.slice(0, n + 1)).length <= maxChars
          )
            n++;
          const text = head(0) + renderRows(list.slice(0, n));
          return {
            text,
            segments: n,
            chars: text.length,
            nextFromSec: n < list.length ? list[n]!.startSec : null,
            ...counts,
            rangesRead: n < list.length ? 0 : 1,
          };
        }
        blocks.push(block);
        chars += block.length + (blocks.length > 1 ? 2 : 0);
        segmentCount += list.length;
      }
      const text = blocks.join('\n\n');
      return {
        text,
        segments: segmentCount,
        chars: text.length,
        nextFromSec: null,
        ...counts,
        rangesRead: blocks.length,
      };
    }
    const rows = await ctx.db
      .select(columns)
      .from(ts)
      .where(startWhere(sessionId, fromSec, toSec))
      .orderBy(asc(ts.startSec), asc(ts.id));
    const render = (n: number) => renderRows(rows.slice(0, n));
    // The most turns whose text fits in maxChars (at least one), by binary search.
    let n = rows.length;
    let text = render(n);
    if (text.length > maxChars && n > 1) {
      let lo = 1;
      let hi = n - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (render(mid).length <= maxChars) lo = mid;
        else hi = mid - 1;
      }
      n = lo;
      // fromSec is inclusive: never stop between segments that start at the same time, or the
      // next page would repeat them. Step back before them (or past them, when they open the page).
      const at = rows[n]!.startSec;
      let m = n;
      while (m > 0 && rows[m - 1]!.startSec === at) m--;
      if (m === 0) while (n < rows.length && rows[n]!.startSec === at) n++;
      else n = m;
      text = render(n);
    }
    let afterToSec: { fromSec: number | null; segments: number } | undefined;
    if (toSec !== undefined) {
      const [rest] = await ctx.db
        .select({
          fromSec: sql<number | null>`min(${ts.startSec})::float8`,
          segments: sql<number>`count(*)::int`,
        })
        .from(ts)
        .where(and(eq(ts.sessionId, sessionId), gte(ts.startSec, toSec)));
      afterToSec = { fromSec: rest?.fromSec ?? null, segments: rest?.segments ?? 0 };
    }
    return {
      text,
      segments: n,
      chars: text.length,
      nextFromSec: n < rows.length ? rows[n]!.startSec : null,
      ...counts,
      ...(afterToSec ? { afterToSec } : {}),
    };
  },
});

type TurnRow = typeof ts.$inferSelect;

function toTranscriptLine(
  r: Pick<TurnRow, 'startSec' | 'endSec' | 'speaker' | 'text' | 'edited'>,
): TranscriptLine {
  return {
    ref: refOf(r.startSec),
    startSec: r.startSec,
    endSec: r.endSec,
    speaker: r.speaker,
    text: r.text,
    edited: r.edited,
  };
}

/** A plain-text pattern as a regular expression matching it literally. */
const regexLiteral = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, (c) => `\\${c}`);

/**
 * The regular expression a find pattern stands for: plain text (`***=` makes the rest literal) or a
 * regex, and with wholeWord only where no letter, digit or _ touches either end (#426).
 */
function patternRegex(pattern: string, regex: boolean, wholeWord: boolean) {
  if (!wholeWord) return regex ? pattern : `***=${pattern}`;
  const body = regex ? `(?:${pattern})` : regexLiteral(pattern);
  return `(?<![[:alnum:]_])${body}(?![[:alnum:]_])`;
}

/** Regex syntax in a plain pattern: it would be searched literally and (almost) never match. */
const REGEX_SYNTAX = /\\[mMyYwWdDsSbB]|\(\?/;

/** The non-empty substrings of a turn's text that `re` (from patternRegex) matches, in order. */
function matchArray(re: string) {
  // Patterns like `x*` also match the empty string everywhere; those hits are dropped.
  return sql`array(select m from (select regexp_substr(${ts.text}, ${re}, 1, n, 'i') as m from generate_series(1, regexp_count(${ts.text}, ${re}, 1, 'i')) as n) as hits where m <> '')`;
}

function findCondition(pattern: string, regex: boolean, wholeWord: boolean) {
  if (!regex && !wholeWord)
    return ilike(ts.text, `%${pattern.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  const re = patternRegex(pattern, regex, wholeWord);
  return sql`(${ts.text} ~* ${re} and cardinality(${matchArray(re)}) > 0)`;
}

function findMatches(pattern: string, regex: boolean, wholeWord = false) {
  return sql`to_jsonb(${matchArray(patternRegex(pattern, regex, wholeWord))})`;
}

/** A question mark followed by SUSPECT_QUESTION_WORDS more words in the same turn. */
const QUESTION_THEN_MORE = `\\?(\\s+\\S+){${SUSPECT_QUESTION_WORDS}}`;
/** The question sentences of such a turn (the split point is right after one of them). */
const QUESTION_SENTENCE = `[^.?!]*\\?(?=(\\s+\\S+){${SUSPECT_QUESTION_WORDS}})`;

/** transcript.find `suspect: true`: one condition per SUSPECT_TURN_REASONS entry, in order. */
function suspectConditions() {
  return [
    sql`(${ts.text} ~ ${QUESTION_THEN_MORE})`,
    sql`(${ts.endSec} - ${ts.startSec} > ${SUSPECT_LONG_SEC})`,
  ];
}

/** Segments within `context` positions (session time order) of the given ones, excluding them. */
async function findContext(ctx: Ctx, sessionId: string, ids: string[], context: number) {
  if (context === 0 || ids.length === 0) return [];
  const near = await ctx.db.execute<{ id: string }>(sql`
    with o as (
      select ${ts.id} as id, row_number() over (order by ${ts.startSec}, ${ts.id}) as rn
      from ${ts} where ${ts.sessionId} = ${sessionId}
    )
    select distinct o.id from o join o hit
      on hit.id in (${sql.join(
        ids.map((i) => sql`${i}`),
        sql`, `,
      )}) and abs(o.rn - hit.rn) <= ${context}`);
  const hit = new Set(ids);
  const want = near.map((r) => r.id).filter((i) => !hit.has(i));
  if (want.length === 0) return [];
  return ctx.db.select().from(ts).where(inArray(ts.id, want));
}

export const transcriptFindOp = transcriptOp({
  name: 'transcript.find',
  description:
    'Find transcript speaker turns in one session (sessionId) — or across a show (showId) or team (teamId), see below — whose text matches `pattern`, or any of `patterns` (up to 20, OR-ed; pass exactly one of the two, or `suspect: true` below), case-insensitive. `speakers` (exact labels, e.g. ["Speaker 3", "Producer"]) keeps only those speakers\' turns; alone (no pattern) it lists every turn of them — e.g. to find the generic labels left after a cleanup. By default patterns are plain text matched as SUBSTRINGS, so a name also matches inside words ("Bert" in "liberty", "AI" in every "said") — pass `wholeWord: true` for names and short words: a match then needs no letter, digit or _ right before or after it ("Bert\'s" still matches). Set `regex: true` to use PostgreSQL regular expressions (POSIX style, e.g. `x ?2`; wholeWord works with it too). A plain pattern containing regex syntax (\\m, \\M, \\y, \\w, (?) is refused with bad_request, since it would be searched literally. Optional fromSec/toSec (seconds from session start) narrow the search to turns that START in [fromSec, toSec), the same rule as transcript.text, so consecutive windows never return a line twice. Regex searches time out after 2 seconds (bad_request). ' +
    'Returns `{ total, lines }`: `total` is the number of matching lines in the range before `limit` is applied; `lines` holds `{ ref, startSec, endSec, speaker, text, edited, matches, patternIndexes }` per matching line (`ref` is the turn start, "@183.4": pass it as `at` to transcript_edit) in time order, without word timings: `matches` lists the distinct matched substrings as written in the text, `patternIndexes` the 0-based indexes into `patterns` that matched (always `[0]` with `pattern`). At most `limit` matching lines (default 500); if total > lines returned, page with fromSec = the startSec of the last line returned (that line comes back again). ' +
    "Optional `context` (0-3, default 0) also returns up to that many neighbouring lines before and after each match (from the whole session, ignoring fromSec/toSec), flagged `context: true` and without matches or patternIndexes; use it when an error may span two turns. Fix what you find with transcript_edit (`at` = the line's ref, `find`/`replace`). " +
    'Many sessions at once: showId (from shows_list) or teamId (every show of the team you can read) instead of sessionId returns `{ total, sessions: [{ sessionId, title, show, total, lines }], sessionsTotal, returned }` — the sessions with a match, most matches first (at most 100), each with its matching lines (as above) in time order, up to `limit` lines in all (default 50, at most 200; `returned` = lines given, total = all matches: read the rest per session with sessionId). context and refsOnly need sessionId (bad_request otherwise). A search over a show or team times out after 2 seconds (bad_request) — narrow it then. ' +
    'Cheaper modes (context is ignored): `countOnly: true` returns only `{ total, counts }`, where counts[i] is the number of lines matching patterns[i] (use it to size a pattern before fetching lines) — plus, with `speakers`, `bySpeaker`: matching lines per speaker label given; and over a show or team it adds `sessions`: [{ sessionId, title, show, total, counts }] for each session with a match, most first (at most 100; sessionsTotal = how many sessions matched) — e.g. every spelling of a name across a team in one call (patterns: ["Kreischer", "Krisher"]); `refsOnly: true` returns `{ total, lines }` with only `{ ref, startSec, speaker }` per line, up to `limit`. For every line of a speaker, pass `speakers` alone (with refsOnly or countOnly as needed), not a regex like `.` with speakers: a pattern is checked against every line and can time out. ' +
    `\`suspect: true\` (instead of pattern/patterns; not with regex) lists turns that may hold two speakers, for checking speaker labels after diarization: each line has \`reasons\` — "question" (a question followed by ${SUSPECT_QUESTION_WORDS}+ more words in the same turn, often the interviewer's question and the guest's answer under one label; \`matches\` holds those question sentences) and/or "long" (longer than ${SUSPECT_LONG_SEC} s). Heuristic: many hits are one speaker asking a rhetorical question, so read each and fix real ones with transcript_edit (\`at\` = the line's ref, \`fromText\` = the first words after the question, \`speaker\` = the other speaker); countOnly gives counts [question, long]. Combine with fromSec/toSec, limit and context as above.`,
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, input) {
    const {
      sessionId,
      showId,
      teamId,
      regex,
      wholeWord,
      fromSec,
      toSec,
      context,
      countOnly,
      refsOnly,
      suspect,
      speakers,
    } = input;
    const bySpeakerOnly = !suspect && input.pattern === undefined && !input.patterns;
    const patterns = suspect || bySpeakerOnly ? [] : (input.patterns ?? [input.pattern ?? '']);
    const limit = input.limit ?? (sessionId ? 500 : FIND_ACROSS_LIMIT_DEFAULT);
    if (!regex) {
      const odd = patterns.find((p) => REGEX_SYNTAX.test(p));
      if (odd !== undefined)
        throw badRequest(
          `Pattern "${odd}" contains regular-expression syntax (\\m, \\M, \\y, \\w, (?) but regex is false, so it would be searched as literal text. Pass regex: true — or, for whole words, plain text with wholeWord: true.`,
        );
    }
    // The sessions searched: one, or (countOnly) every session of a show or of a team's readable shows.
    let scope: SQL;
    if (sessionId) {
      await requireSource(ctx, sessionId, 'read');
      await ensureMigrated(ctx.db, sessionId);
      scope = eq(ts.sessionId, sessionId);
    } else if (showId) {
      await host().requireSpace(ctx, showId, 'read');
      scope = inSources(await host().sourcesIn(ctx, { showId }));
    } else {
      await host().requireTeamMember(ctx, teamId!);
      scope = inSources(await host().sourcesIn(ctx, { teamId: teamId! }));
    }
    try {
      // Bound regex cost: this op's transaction is read-only, so a local timeout is safe.
      // A count over a whole show or team is bounded the same way.
      if (regex || wholeWord || suspect || !sessionId)
        await ctx.db.execute(sql`set local statement_timeout = '2s'`);
      const conditions = suspect
        ? suspectConditions()
        : bySpeakerOnly
          ? [sql`true`]
          : patterns.map((p) => findCondition(p, regex, wholeWord));
      const where = and(
        scope,
        fromSec !== undefined ? gte(ts.startSec, fromSec) : undefined,
        toSec !== undefined ? lt(ts.startSec, toSec) : undefined,
        speakers ? inArray(ts.speaker, speakers) : undefined,
        or(...conditions),
      );
      const countsOf = sql<number[]>`jsonb_build_array(${sql.join(
        conditions.map((cond) => sql`count(*) filter (where ${cond})`),
        sql`, `,
      )})`;
      const countAll = async () => {
        const [c] = await ctx.db
          .select({ total: sql<number>`count(*)::int`, counts: countsOf })
          .from(ts)
          .where(where);
        return { total: c?.total ?? 0, counts: c?.counts ?? patterns.map(() => 0) };
      };
      if (countOnly) {
        const all = await countAll();
        let bySpeaker: Record<string, number> | undefined;
        if (speakers) {
          bySpeaker = Object.fromEntries(speakers.map((sp) => [sp, 0]));
          for (const r of await ctx.db
            .select({ speaker: ts.speaker, n: sql<number>`count(*)::int` })
            .from(ts)
            .where(where)
            .groupBy(ts.speaker))
            bySpeaker[r.speaker] = r.n;
        }
        if (sessionId) return { ...all, ...(bySpeaker ? { bySpeaker } : {}) };
        const perSession = await labelled(
          ctx,
          await ctx.db
            .select({
              sessionId: ts.sessionId,
              total: sql<number>`count(*)::int`,
              counts: countsOf,
            })
            .from(ts)
            .where(where)
            .groupBy(ts.sessionId),
        );
        return {
          ...all,
          ...(bySpeaker ? { bySpeaker } : {}),
          sessions: perSession.slice(0, FIND_SESSIONS_MAX),
          sessionsTotal: perSession.length,
        };
      }
      if (!sessionId) {
        // Lines over a show or team (#426), grouped by session, most matches first.
        const perSession = await labelled(
          ctx,
          await ctx.db
            .select({ sessionId: ts.sessionId, total: sql<number>`count(*)::int` })
            .from(ts)
            .where(where)
            .groupBy(ts.sessionId),
        );
        const listed = perSession.slice(0, FIND_SESSIONS_MAX);
        const order = listed.map((r) => r.sessionId);
        const rows = order.length
          ? await ctx.db
              .select({
                row: ts,
                hits: sql<string[][]>`jsonb_build_array(${sql.join(
                  suspect
                    ? [findMatches(QUESTION_SENTENCE, true)]
                    : patterns.map((p) => findMatches(p, regex, wholeWord)),
                  sql`, `,
                )})`,
              })
              .from(ts)
              .where(and(where, inArray(ts.sessionId, order)))
              .orderBy(
                sql`array_position(array[${sql.join(
                  order.map((i) => sql`${i}`),
                  sql`, `,
                )}]::text[], ${ts.sessionId})`,
                asc(ts.startSec),
                asc(ts.id),
              )
              .limit(limit)
          : [];
        const linesOf = new Map<string, TranscriptFindLine[]>();
        for (const { row, hits } of rows) {
          const line: TranscriptFindLine = {
            ...toTranscriptLine(row),
            matches: [...new Set(hits.flat().map((m) => (suspect ? m.trim() : m)))],
            ...(suspect ? {} : { patternIndexes: hits.flatMap((h, i) => (h.length ? [i] : [])) }),
          };
          linesOf.set(row.sessionId, [...(linesOf.get(row.sessionId) ?? []), line]);
        }
        return {
          total: perSession.reduce((n, r) => n + r.total, 0),
          sessions: listed.map((r) => ({ ...r, lines: linesOf.get(r.sessionId) ?? [] })),
          sessionsTotal: perSession.length,
          returned: rows.length,
        };
      }
      if (refsOnly) {
        const rows = await ctx.db
          .select({ startSec: ts.startSec, speaker: ts.speaker })
          .from(ts)
          .where(where)
          .orderBy(asc(ts.startSec), asc(ts.id))
          .limit(limit);
        const total = rows.length < limit ? rows.length : (await countAll()).total;
        return { total, lines: rows.map((r) => ({ ref: refOf(r.startSec), ...r })) };
      }
      const rows = await ctx.db
        .select({
          row: ts,
          hits: sql<string[][]>`jsonb_build_array(${sql.join(
            suspect
              ? [findMatches(QUESTION_SENTENCE, true)]
              : patterns.map((p) => findMatches(p, regex, wholeWord)),
            sql`, `,
          )})`,
          flags: suspect
            ? sql<boolean[]>`jsonb_build_array(${sql.join(conditions, sql`, `)})`
            : sql<null>`null`,
        })
        .from(ts)
        .where(where)
        .orderBy(asc(ts.startSec), asc(ts.id))
        .limit(limit);
      const hitIds = rows.map(({ row }) => row.id);
      const lines: TranscriptFindLine[] = rows.map(({ row, hits, flags }) =>
        suspect
          ? {
              ...toTranscriptLine(row),
              matches: [...new Set(hits.flat().map((m) => m.trim()))],
              reasons: SUSPECT_TURN_REASONS.filter((_, i) => flags?.[i]),
            }
          : {
              ...toTranscriptLine(row),
              matches: [...new Set(hits.flat())],
              patternIndexes: hits.flatMap((h, i) => (h.length > 0 ? [i] : [])),
            },
      );
      const total = rows.length < limit ? rows.length : (await countAll()).total;
      const around = await findContext(ctx, sessionId, hitIds, context);
      if (around.length === 0) return { total, lines };
      return {
        total,
        lines: [
          ...lines,
          ...around.map((r): TranscriptFindLine => ({ ...toTranscriptLine(r), context: true })),
        ].sort((a, b) => a.startSec - b.startSec),
      };
    } catch (e) {
      const err = e as { code?: string; cause?: { code?: string; message?: string } };
      const code = err.code ?? err.cause?.code;
      // 2201B invalid_regular_expression
      if (code === '2201B') {
        throw badRequest(
          `Invalid regular expression: ${err.cause?.message ?? patterns.join(' | ')}`,
        );
      }
      // 57014 query_canceled (statement_timeout)
      if (code === '57014') {
        throw badRequest(
          'Pattern too slow: simplify the regular expression or narrow fromSec/toSec. (For every line of a speaker, pass speakers alone, without a pattern.)',
        );
      }
      throw e;
    }
  },
});

/** Most sessions a show- or team-wide transcript.find count lists. */
const FIND_SESSIONS_MAX = 100;
/** transcript.find lines over a show or team when no limit is given. */
const FIND_ACROSS_LIMIT_DEFAULT = 50;

/** Lower-case a word and drop punctuation, so "Okay." matches "okay". */
const normWord = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// ── transcript.replace: find/replace rules over an existing transcript (#24) ──

/** transcript.replace refuses calls with more turns × rules than this. */
const MAX_REPLACE_WORK = 200_000;
/** Total time all rules of one transcript.replace call may take in PostgreSQL. */
const REPLACE_BUDGET_MS = 5000;

/** Changes a compact transcript.replace dry run shows as samples. */
const REPLACE_SAMPLES = 5;
const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch);

/** Where the last `words` words of `cs` (and any word cut at its end) begin. */
function wordsBack(cs: readonly string[], words: number): number {
  let i = cs.length;
  while (i > 0 && !isSpace(cs[i - 1])) i--;
  for (let w = 0; w < words && i > 0; w++) {
    while (i > 0 && isSpace(cs[i - 1])) i--;
    while (i > 0 && !isSpace(cs[i - 1])) i--;
  }
  return i;
}

/**
 * `before` and `after` cut to the span from the first to the last difference plus `words` words
 * of context either side (`…` marks a cut); a span over `maxSpan` characters is cut in the
 * middle, between words. Works on code points, so a surrogate pair is never split.
 */
function diffExcerpt(
  before: string,
  after: string,
  words = 3,
  maxSpan = 120,
): { before: string; after: string } {
  const b = Array.from(before);
  const a = Array.from(after);
  const max = Math.min(b.length, a.length);
  let p = 0;
  while (p < max && b[p] === a[p]) p++;
  let q = 0;
  while (q < max - p && b[b.length - 1 - q] === a[a.length - 1 - q]) q++;
  const start = wordsBack(b.slice(0, p), words);
  const tail = b.slice(b.length - q);
  const end = tail.length - wordsBack([...tail].reverse(), words);
  const cut = (cs: string[]) => {
    let mid = cs.slice(start, cs.length - q + end);
    if (mid.length > maxSpan) {
      // Cut at word boundaries, so the elision never leaves half a word ("all f…d?") that reads
      // like a change.
      const head = mid.slice(0, maxSpan / 2);
      const tail = mid.slice(-maxSpan / 2);
      const headEnd = head.findLastIndex(isSpace);
      const tailStart = tail.findIndex(isSpace);
      mid = [
        ...(headEnd > 0 ? head.slice(0, headEnd) : head),
        ' … ',
        ...(tailStart >= 0 ? tail.slice(tailStart + 1) : tail),
      ];
    }
    return `${start > 0 ? '…' : ''}${mid.join('')}${end < tail.length ? '…' : ''}`;
  };
  return { before: cut(b), after: cut(a) };
}

export const transcriptReplaceOp = transcriptOp({
  name: 'transcript.replace',
  description:
    'Apply find/replace rules to the existing transcript of one session, e.g. `rules: [{ find: "doctor", replace: "dr", wholeWord: true }]`. ' +
    'Rule fields are those of the show setting `transcriptRules` (see shows_update): `find` is plain text unless `regex: true`, then a PostgreSQL regular expression, the same dialect as transcript_find (`\\m`/`\\M` word boundaries; `\\1`…`\\9` in `replace` insert capture groups); `wholeWord` only matches whole words; matching is case-insensitive unless `caseSensitive: true`; such literal (non-regex) case-insensitive rules keep the case of each match unless `preserveCase: false`: a match starting with a capital gets its replacement capitalised ("The 5,711" with `the 5,711 → the 5711` gives "The 5711"), an ALL CAPS match gets a one-word replacement upper-cased, and a replacement with a capital after its first letter ("FUBU", "iPhone") always goes in as written; rules run in order on each speaker turn. ' +
    "Omit `rules` to apply the show's saved transcriptRules (e.g. to a session transcribed before they were set). Optional fromSec/toSec (seconds from session start) limit it to turns overlapping that range. " +
    'Set `dryRun: true` first to preview: nothing is written and the result lists the would-be changes. Otherwise all changes apply in one transaction as transcript edits (like transcript_edit: kept across re-transcription), one per changed stretch of words, each its own change-log entry, undoable one by one; all entries of one call share a groupId, so changes_revertGroup undoes the whole call at once; unchanged words keep their word timings. Turns a rule would empty are left unchanged. ' +
    'Limits (bad_request): invalid regexes or ones matching empty text; turns × rules over 200000 (narrow fromSec/toSec); a rule running over 2 s or all rules over 5 s. Turns over 20000 characters are skipped. ' +
    'Returns `{ dryRun, changed, rules: [{ find, replace, count }], segments: [{ ref, startSec, endSec, speaker, before, after }], truncated }`; `count` is how many matches changed the text (text already as the rule writes it is not counted), `changed` how many turns changed; `segments` lists at most 500 changes in time order (truncated is then true; narrow fromSec/toSec to see the rest). ' +
    `Agents get \`{ dryRun, changed, replacements, rules: [{ find, count }], samples? }\` instead by default (compact; pass \`compact: false\` for the full result, tens of KB on long sessions): \`replacements\` is the total match count, \`rules\` lists only rules that matched, and a dry run adds \`samples\`: the first ${REPLACE_SAMPLES} changes as \`{ ref, startSec, before, after }\`, each cut to the span from its first to its last changed word plus 3 words of context either side (\`…\` marks a cut). Check specific lines with transcript_find. A dry run with caseSensitive rules also returns \`caseNearMisses\`: [{ find, count, samples: [{ ref, startSec, text }] }] — occurrences that differ from \`find\` only in case, which the rule skips (e.g. "no CD" for \`No CD\`) and no other rule of the call handles (text already equal to the replacement is not listed): add a rule for them if they are the same mistake. To fix every case of a word to one exact spelling (HIMSS, himss, Himss → Hims), one case-insensitive rule with \`preserveCase: false\` does it — no need for a caseSensitive rule per variant. Rules cannot tell a quoted mistake (a host mocking a mispronunciation) from a real one: check the dry-run samples (or transcript_find the find text first) and exclude those stretches with fromSec/toSec, or fix the rest place by place with transcript_edit.`,
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { sessionId, rules: given, fromSec, toSec, dryRun, compact }) {
    const session = await requireSource(ctx, sessionId, 'write');
    await ensureMigrated(ctx.db, sessionId);
    if (!dryRun) await lockLiveTranscript(ctx.db, sessionId);
    let rules = given;
    if (!rules) {
      rules = (await host().transcriptionSettings(ctx.db, session.showId)).transcriptRules;
      if (!rules.length)
        throw badRequest(
          'This show has no transcript rules. Pass `rules`, or save them on the show with shows_update.',
        );
    }
    await checkRules(ctx.db, rules);
    const rows = await ctx.db
      .select()
      .from(ts)
      .where(rangeWhere(sessionId, fromSec, toSec))
      .orderBy(asc(ts.startSec));
    if (rows.length * rules.length > MAX_REPLACE_WORK)
      throw badRequest(
        `${rows.length} turns × ${rules.length} rules is too much for one call (limit ${MAX_REPLACE_WORK}); narrow fromSec/toSec or pass fewer rules.`,
      );
    const run = await runRules(
      ctx.db,
      rows.map((r) => r.text),
      rules,
      { budgetMs: REPLACE_BUDGET_MS, onError: 'throw' },
    );

    const changes: TranscriptReplaceChange[] = [];
    const writer = dryRun ? null : await writerFor(ctx, sessionId);
    for (const [i, row] of rows.entries()) {
      const text = run.texts[i]!;
      if (text === row.text) continue;
      const after = text.trim();
      // A rule that empties a turn leaves it alone.
      if (!after || after === row.text) continue;
      if (writer && row.words.length) {
        const [i0, i1] = writer.range(row.lane, mid(row.words[0]!), mid(row.words.at(-1)!));
        await writer.text(row.lane, i0, i1, tokens(after));
      }
      changes.push({
        ref: refOf(row.startSec),
        startSec: row.startSec,
        endSec: row.endSec,
        speaker: row.speaker,
        before: row.text,
        after,
      });
    }
    if (writer?.rows.length) {
      await ctx.recordMany(writer.rows.map((e) => editChange(session, e)));
      await resolveTranscript(ctx.db, sessionId);
      publishTranscript(ctx, sessionId);
    }
    const nearMisses = dryRun
      ? await caseNearMisses(ctx, rangeWhere(sessionId, fromSec, toSec), rules)
      : [];
    const near = nearMisses.length ? { caseNearMisses: nearMisses } : {};
    if (compact)
      return {
        dryRun,
        changed: changes.length,
        replacements: run.counts.reduce((n, c) => n + c, 0),
        rules: rules.flatMap((r, i) =>
          run.counts[i] ? [{ find: r.find, count: run.counts[i] }] : [],
        ),
        ...(dryRun && {
          samples: changes.slice(0, REPLACE_SAMPLES).map((c) => ({
            ref: c.ref,
            startSec: c.startSec,
            ...diffExcerpt(c.before, c.after),
          })),
        }),
        ...near,
      };
    return {
      dryRun,
      changed: changes.length,
      rules: ruleCounts(rules, run.counts),
      segments: changes.slice(0, TRANSCRIPT_REPLACE_LIST_LIMIT),
      truncated: changes.length > TRANSCRIPT_REPLACE_LIST_LIMIT,
      ...near,
    };
  },
});

/**
 * transcript.replace dry runs (#430): for each caseSensitive rule, the lines where `find` occurs
 * in another case that no rule of the call handles, e.g. "no CD" for a rule `No CD → NOCD`.
 */
async function caseNearMisses(ctx: Ctx, where: SQL | undefined, rules: TranscriptRule[]) {
  const out: NonNullable<TranscriptReplaceResult['caseNearMisses']> = [];
  for (const rule of rules) {
    if (!rule.caseSensitive) continue;
    const { pattern } = ruleSql(rule);
    // A match in another case is a near miss unless some rule of the call handles it (it matches
    // as that rule's flags say) or it is already this rule's replacement ("Kill Tony").
    const handled = sql.join(
      rules.map((r) => {
        const q = ruleSql(r);
        return q.flags.includes('i') ? sql`m ~* ${q.pattern}` : sql`m ~ ${q.pattern}`;
      }),
      sql` or `,
    );
    const missed = sql<number>`(select count(*)::int from (select regexp_substr(${ts.text}, ${pattern}, 1, n, 'i') as m from generate_series(1, regexp_count(${ts.text}, ${pattern}, 1, 'i')) as n) as hits where m <> ${rule.replace} and not (${handled}))`;
    // A savepoint with its own timeout: a slow or odd regex skips this hint, never the dry run.
    const rows = await ctx.db
      .transaction(async (tx) => {
        await tx.execute(sql`set local statement_timeout = '2s'`);
        return tx
          .select({
            startSec: ts.startSec,
            text: ts.text,
            n: sql<number>`${missed}::int`,
            total: sql<number>`(sum(${missed}) over ())::int`,
          })
          .from(ts)
          .where(and(where, sql`${missed} > 0`))
          .orderBy(asc(ts.startSec))
          .limit(3);
      })
      .catch(() => []);
    if (!rows.length) continue;
    out.push({
      find: rule.find,
      count: rows[0]!.total,
      samples: rows.slice(0, 3).map((r) => ({
        ref: refOf(r.startSec),
        startSec: r.startSec,
        text: r.text.length > 160 ? `${r.text.slice(0, 159)}…` : r.text,
      })),
    });
  }
  return out;
}

/** An EditWriter over the session's resolved words, attributed to the actor. */
async function writerFor(ctx: Ctx, sessionId: string): Promise<EditWriter> {
  const { runs, edits, lanes } = await resolvedWords(ctx.db, sessionId);
  const speakerOf = await speakerResolver(ctx.db, sessionId, runs, edits);
  return new EditWriter(
    ctx.db,
    sessionId,
    lanes,
    { userId: ctx.actor.user.id, via: ctx.actor.via },
    (k) => speakerOf(k).label,
  );
}

// ── Editing: transcript.edit and its helpers ──────────────────────────────────────────────────

type EditRow = typeof transcriptEdits.$inferSelect;
type SessionRow = SourceRef;

export function toEditInfo(e: EditRow): TranscriptEditInfo {
  return {
    id: e.id,
    kind: e.kind,
    startSec: e.startSec,
    endSec: e.endSec,
    fromText: e.fromText,
    toText: e.toText,
    speaker: e.kind === 'speaker' ? e.speakerLabel : null,
    status: e.status,
    createdAt: iso(e.createdAt)!,
  };
}

const clip = (t: string, n = 60) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/** The change-log entry of a new edit. */
function editChange(session: SessionRow, e: EditRow) {
  const what =
    e.kind === 'speaker'
      ? `speaker ${e.fromSpeaker ?? '?'} → ${e.speakerLabel}`
      : e.fromText
        ? `"${clip(e.fromText)}" → "${clip(e.toText ?? '')}"`
        : `inserted "${clip(e.toText ?? '')}"`;
  return {
    entity: 'transcript_edit' as const,
    entityId: e.id,
    kind: 'create' as const,
    summary: `Edited transcript at ${secondsToClock(e.startSec)}: ${what}`,
    showId: session.showId,
    sessionId: session.id,
    before: null,
    after: snapshot(e),
  };
}

/** Old stretches of at least this many words are guarded against losing most of them. */
const SHRINK_MIN_WORDS = 8;

/**
 * `text` replaces every word of a stretch: refuse it for agents (unless `force`) when it keeps
 * under half of the old words, which usually means only the fixed sentence was sent.
 */
function guardShrink(
  ctx: Ctx,
  old: RWord[],
  text: string,
  force: boolean | undefined,
  where: string,
) {
  if (force || ctx.actor.via !== 'mcp' || old.length < SHRINK_MIN_WORDS) return;
  const left = new Map<string, number>();
  for (const w of text.split(/\s+/).map(normWord).filter(Boolean))
    left.set(w, (left.get(w) ?? 0) + 1);
  let kept = 0;
  for (const w of old.map((x) => normWord(x.w)).filter(Boolean)) {
    const n = left.get(w) ?? 0;
    if (n > 0) {
      kept++;
      left.set(w, n - 1);
    }
  }
  if (kept * 2 < old.length)
    throw badRequest(
      `${where}: the new text keeps ${kept} of the ${old.length} words there — text replaces EVERY word of the turn (or range). To fix part of it, send find/replace instead; to really replace it, pass force: true. Nothing was changed.`,
    );
}

/** Seconds from an `at` value: "@183.4", "183.4" or 183.4. */
const atSeconds = (at: string | number) =>
  typeof at === 'number' ? at : Number(at.replace(/^@/, ''));

/** Half the 0.1 s step of printed stamps: a stamp may be this far from the moment it names. */
const STAMP_SLACK = 0.06;

/** The turn holding `sec` (a stamp printed by transcript.text), as a time range. */
function turnAt(
  turns: TurnRow[],
  sec: number,
  where: string,
): { s: number; e: number; turn: TurnRow } {
  let best: TurnRow | undefined;
  for (const t of turns) {
    if (t.startSec - STAMP_SLACK > sec) break;
    if (t.endSec + STAMP_SLACK >= sec) best = t;
  }
  if (!best)
    throw badRequest(
      `${where}: no turn is speaking at @${sec.toFixed(1)}; use an @ stamp from transcript_text, or fromSec/toSec.`,
    );
  return { s: best.startSec, e: best.endSec, turn: best };
}

/** Index of the word where `phrase` starts in words [i0, i1) (word by word, ignoring case and punctuation). */
function phraseAt(words: RWord[], i0: number, i1: number, phrase: string, where: string): number {
  const want = normTokens(phrase);
  if (!want.length) throw badRequest(`${where}: fromText has no words.`);
  const norm = words.slice(i0, i1).map((w) => normTokens(w.w).join(' '));
  const hits: number[] = [];
  for (let i = 0; i + want.length <= norm.length; i++)
    if (want.every((t, j) => norm[i + j] === t)) hits.push(i0 + i);
  if (hits.length !== 1)
    throw badRequest(
      `${where}: fromText "${phrase}" ${hits.length ? `occurs ${hits.length} times` : 'is not'} in that turn or range (matched word by word, ignoring case and punctuation); give more words.`,
    );
  return hits[0]!;
}

export const transcriptEditOp = transcriptOp({
  name: 'transcript.edit',
  description:
    'Correct a session transcript: words, and who says them. Edits are stored on top of the machine transcription, anchored by time and by the words they replace, so a later re-transcription (media_retranscribe) keeps them wherever the words still match (and flags the rest for transcript_review). Times are seconds from session start. ' +
    'Send `edits: [{ …where, …what }]` (up to 500, applied in order, one transaction). Where — exactly one of: `at`, a moment as transcript_text prints it ("@183.4", or seconds): the turn speaking then; `fromSec` + `toSec`: the words in that time range; `speakerLabel` (only to rename a speaker, below). What: `find` + `replace` — an exact, case-sensitive phrase that must occur exactly once there (best for a word or name); `text` — the new text of EVERY word there (send the whole turn, not just the fixed sentence: a text keeping under half the old words of 8+ is refused for agents unless `force: true`; with fromSec/toSec over no words it inserts the text there); `speaker` — who says those words (a person\'s name joins the team\'s speaker list; a generic "Speaker 3" stays a plain label), with `fromText` (a phrase in that turn) only from that phrase to the end of the turn: the fix for a question and its answer under one label. ' +
    '`speakerLabel` + `speaker` renames a speaker: every word now labelled speakerLabel (or only those in fromSec/toSec) is said by `speaker` — e.g. { speakerLabel: "Speaker 2", speaker: "Dana Kim" }; for the transcriber\'s own speakers this names the voice for the whole session in one stored change. ' +
    "Add `enrollVoice: true` (session-wide renames to a person's name only) to also keep that voice, so future stt transcriptions name the person by themselves (a voice match of 0.65 or more names them; a weaker match shows in transcript_review suggestedSpeakers). A voiceprint is biometric data: enroll only when the person agreed, or a host of the show agrees for a guest — you are recorded as consenting. Only the stt transcriber's speakers carry a voice. transcript_forgetVoice deletes a person's voiceprints. " +
    'Each item becomes one or more stored edits (one per changed stretch of words), each its own change-log entry; all entries of one call share a groupId, so changes_revertGroup undoes the call (the Agents tab shows it as one row with "Undo all"). An item that changes nothing stores nothing. If any item fails (bad_request naming it), nothing changes. ' +
    "Returns `{ edits, renamed, enrolled, lines }`: the edits stored, how many speakers were renamed session-wide, how many voiceprints were stored, and the turns touched as `{ ref, startSec, endSec, speaker, text, edited }` lines. Agents get `{ edits: <count>, renamed, refs }` by default (compact: refs are the touched turns' starts); pass `compact: false` for the full result.",
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { sessionId, edits: items, compact }) {
    const session = await requireSource(ctx, sessionId, 'write', 'share');
    await ensureMigrated(ctx.db, sessionId);
    await lockLiveTranscript(ctx.db, sessionId);
    const turns = await ctx.db
      .select()
      .from(ts)
      .where(eq(ts.sessionId, sessionId))
      .orderBy(asc(ts.startSec), asc(ts.lane));
    const { runs, edits, lanes } = await resolvedWords(ctx.db, sessionId);
    const speakerOf = await speakerResolver(ctx.db, sessionId, runs, edits);
    const writer = new EditWriter(
      ctx.db,
      sessionId,
      lanes,
      { userId: ctx.actor.user.id, via: ctx.actor.via },
      (k) => speakerOf(k).label,
    );
    const laneIds = () => [...writer.lanes.keys()].sort((a, b) => a - b);
    const touched: [number, number][] = [];
    let renamed = 0;
    let enrolled = 0;
    const mapChanges: Parameters<Ctx['record']>[0][] = [];
    for (const [n, item] of items.entries()) {
      const where = `edits[${n}]`;
      // A rename of a speaker over the session (or a range).
      if (item.speakerLabel !== undefined) {
        const target = await speakerTarget(
          ctx.db,
          session.teamId,
          item.speaker!,
          ctx.actor.user.id,
        );
        const whole = item.fromSec === undefined;
        let hit = 0;
        if (whole) {
          // The transcriber's clusters with that label: name them once for the session.
          const clusters = new Map<string, { runId: string; cluster: number }>();
          for (const w of flatLanes(writer.lanes)) {
            if (!w.k.startsWith('r:') || speakerOf(w.k).label !== item.speakerLabel) continue;
            clusters.set(w.k, parseRunKey(w.k)!);
          }
          for (const { runId, cluster } of clusters.values()) {
            const [prev] = await ctx.db
              .select()
              .from(sessionSpeakers)
              .where(and(eq(sessionSpeakers.runId, runId), eq(sessionSpeakers.cluster, cluster)));
            const values = {
              speakerId: target.speakerId,
              label: target.speakerId ? null : target.label,
              source: 'confirmed' as const,
              score: null,
            };
            const [row] = prev
              ? await ctx.db
                  .update(sessionSpeakers)
                  .set(values)
                  .where(eq(sessionSpeakers.id, prev.id))
                  .returning()
              : await ctx.db
                  .insert(sessionSpeakers)
                  .values({ id: newId('ssp'), sessionId, runId, cluster, ...values })
                  .returning();
            mapChanges.push({
              entity: 'session_speaker',
              entityId: row!.id,
              kind: prev ? 'update' : 'create',
              summary: `Named speaker ${item.speakerLabel} as ${target.label}`,
              showId: session.showId,
              sessionId,
              before: prev ? snapshot(prev) : null,
              after: snapshot(row),
            });
            hit++;
            renamed++;
          }
          if (item.enrollVoice) {
            if (!target.speakerId)
              throw badRequest(
                `${where}: enrollVoice needs a person's name as speaker, not a generic label like "${target.label}".`,
              );
            const prints = await enrollVoices(ctx.db, {
              speakerId: target.speakerId,
              sessionId,
              clusters: [...clusters.values()],
              actorId: ctx.actor.user.id,
            });
            if (!prints.length)
              throw badRequest(
                `${where}: no voice to enroll for "${item.speakerLabel}": only the stt transcriber's own speakers carry a voice (not Deepgram's, an imported transcript's, or labels set by edits). Rename without enrollVoice, or re-transcribe with stt first.`,
              );
            for (const p of prints)
              mapChanges.push({
                entity: 'speaker_voiceprint',
                entityId: p.id,
                kind: 'create',
                summary: `Enrolled the voice of ${target.label} (from ${item.speakerLabel})`,
                showId: session.showId,
                sessionId,
                before: null,
                after: voiceprintSnapshot(p),
              });
            enrolled += prints.length;
          }
        }
        // Words given that label by edits (or, in a range, every word with it): relabel them.
        const wanted = (w: RWord) =>
          speakerOf(w.k).label === item.speakerLabel && (!whole || !w.k.startsWith('r:'));
        for (const lane of laneIds()) {
          const [r0, r1] = whole
            ? [0, writer.words(lane).length]
            : writer.range(lane, item.fromSec!, item.toSec!);
          let i = r0;
          while (i < r1) {
            if (!wanted(writer.words(lane)[i]!)) {
              i++;
              continue;
            }
            let j = i;
            while (j < r1 && wanted(writer.words(lane)[j]!)) j++;
            const row = await writer.speaker(lane, i, j, target);
            if (row) touched.push([row.startSec, row.endSec]);
            hit++;
            i = j;
          }
        }
        if (!hit) {
          const labels = [...new Set(turns.map((t) => t.speaker))].slice(0, 30);
          throw badRequest(
            `${where}: no words are labelled "${item.speakerLabel}"${whole ? '' : ' in that range'}. Labels in this session: ${labels.map((l) => `"${l}"`).join(', ') || 'none'}.`,
          );
        }
        continue;
      }
      // Where: the turn at `at` (its lane), or a time range (the main lane for text; every lane
      // for a speaker).
      const span =
        item.at !== undefined
          ? turnAt(turns, atSeconds(item.at), where)
          : { s: item.fromSec!, e: item.toSec!, turn: undefined };
      const lane = span.turn?.lane ?? 0;
      let [i0, i1] = writer.range(lane, span.s, span.e);
      if (item.find !== undefined || item.text !== undefined) {
        const scope = writer.words(lane).slice(i0, i1);
        let next: string;
        if (item.find !== undefined) {
          const text = scope.map((w) => w.w).join(' ');
          const count = text.split(item.find).length - 1;
          if (count !== 1)
            throw badRequest(
              `${where}: find "${clip(item.find, 80)}" ${count ? `occurs ${count} times` : 'was not found'} in ${item.at !== undefined ? `the turn at ${refOf(span.s)}` : 'that range'} (exact, case-sensitive, words separated by single spaces; it must occur once — add surrounding words).`,
            );
          next = text.replace(item.find, () => item.replace ?? '');
        } else {
          next = item.text!;
          guardShrink(ctx, scope, next, item.force, where);
          if (!scope.length && item.at !== undefined)
            throw badRequest(`${where}: no words at ${refOf(span.s)}.`);
        }
        const rows = await writer.text(lane, i0, i1, tokens(next));
        for (const r of rows) touched.push([r.startSec, r.endSec]);
        [i0, i1] = writer.range(lane, span.s, span.e);
      }
      if (item.speaker !== undefined) {
        const target = await speakerTarget(ctx.db, session.teamId, item.speaker, ctx.actor.user.id);
        const targetLanes = span.turn || item.fromText !== undefined ? [lane] : laneIds();
        let any = false;
        for (const l of targetLanes) {
          let [a, b] = writer.range(l, span.s, span.e);
          if (b <= a) continue;
          any = true;
          if (item.fromText !== undefined)
            a = phraseAt(writer.words(l), a, b, item.fromText, where);
          const row = await writer.speaker(l, a, b, target);
          if (row) touched.push([row.startSec, row.endSec]);
        }
        if (!any) throw badRequest(`${where}: no words there to give a speaker.`);
      }
    }
    if (writer.rows.length || mapChanges.length) {
      await ctx.recordMany([...mapChanges, ...writer.rows.map((e) => editChange(session, e))]);
      await resolveTranscript(ctx.db, sessionId);
      publishTranscript(ctx, sessionId);
    }
    const lines = touched.length
      ? (
          await ctx.db
            .select()
            .from(ts)
            .where(
              and(
                eq(ts.sessionId, sessionId),
                or(
                  ...touched.map(([s, e]) =>
                    and(lte(ts.startSec, e + 0.001), gte(ts.endSec, s - 0.001)),
                  ),
                ),
              ),
            )
            .orderBy(asc(ts.startSec))
        ).map(toTranscriptLine)
      : [];
    if (enrolled) transcriptsHost().voiceprintsChanged?.(ctx, session.teamId);
    if (compact)
      return {
        edits: writer.rows.length,
        renamed,
        ...(enrolled ? { enrolled } : {}),
        refs: lines.map((l) => l.ref),
      };
    return { edits: writer.rows.map(toEditInfo), renamed, enrolled, lines };
  },
});

export const transcriptVoicesOp = transcriptOp({
  name: 'transcript.voices',
  description:
    "The team's enrolled voices: each team speaker with voiceprints, how many prints and from how many sessions, and who consented to each enrollment and when (newest first). `sessionId`: any session of the team (it names the team). Read-only. Enroll with transcript_edit { speakerLabel, speaker, enrollVoice: true }; delete with transcript_forgetVoice. Returns `{ voices: [{ speaker, prints, sessions, lastEnrolledAt, consents: [{ by, at }] }] }` (`by`: the consenting user's name, null when the account is gone or has no name); empty when nobody is enrolled. Team members only.",
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { sessionId }) {
    const session = await requireSource(ctx, sessionId, 'read');
    // The team's voices, not just this source's: members only (a show guest sees none).
    await host().requireTeamMember(ctx, session.teamId);
    const rows = await ctx.db
      .select({
        speaker: speakers.name,
        sessionId: speakerVoiceprints.sourceSessionId,
        at: speakerVoiceprints.consentedAt,
        byId: speakerVoiceprints.consentedBy,
        by: users.name,
      })
      .from(speakerVoiceprints)
      .innerJoin(speakers, eq(speakers.id, speakerVoiceprints.speakerId))
      .leftJoin(users, eq(users.id, speakerVoiceprints.consentedBy))
      .where(eq(speakers.teamId, session.teamId))
      .orderBy(asc(speakers.name), sql`${speakerVoiceprints.consentedAt} desc`);
    const bySpeaker = new Map<
      string,
      {
        prints: number;
        sessions: Set<string>;
        consents: Map<string, { by: string | null; at: Date }>;
      }
    >();
    for (const r of rows) {
      let v = bySpeaker.get(r.speaker);
      if (!v) {
        v = { prints: 0, sessions: new Set(), consents: new Map() };
        bySpeaker.set(r.speaker, v);
      }
      v.prints++;
      v.sessions.add(r.sessionId);
      // Rows come newest first: the first row of each consenting user is their latest.
      const who = r.byId ?? '';
      if (!v.consents.has(who)) v.consents.set(who, { by: r.by || null, at: r.at });
    }
    return {
      voices: [...bySpeaker].map(([speaker, v]) => {
        const consents = [...v.consents.values()].map((c) => ({
          by: c.by,
          at: c.at.toISOString(),
        }));
        return {
          speaker,
          prints: v.prints,
          sessions: v.sessions.size,
          // Every speaker here has a print, so a consent.
          lastEnrolledAt: consents[0]!.at,
          consents,
        };
      }),
    };
  },
});

export const transcriptForgetVoiceOp = transcriptOp({
  name: 'transcript.forgetVoice',
  description:
    "Delete every enrolled voiceprint of a team speaker (biometric data: when the person asks, or a voice was enrolled by mistake), take them out of the team's transcription profile, and erase their voice from stored transcriptions (the voice vectors of the speakers named them). Anyone who may edit a session of the team may do it. `sessionId`: any session of the team (it names the team); `speaker`: the person's name as transcripts show it. Names already in transcripts stay; future transcriptions no longer recognise the voice. Cannot be undone: to recognise the voice again, name the speaker with transcript_edit { speakerLabel, speaker, enrollVoice: true }. Returns `{ speaker, forgotten, erased }` (prints deleted, transcription speakers whose voice was erased; 0 when there were none).",
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { sessionId, speaker }) {
    const session = await requireSource(ctx, sessionId, 'write');
    const [sp] = await ctx.db
      .select({ id: speakers.id, name: speakers.name })
      .from(speakers)
      .where(
        and(eq(speakers.teamId, session.teamId), sql`lower(${speakers.name}) = lower(${speaker})`),
      );
    if (!sp) throw badRequest(`No speaker named "${speaker}" in this team.`);
    const gone = await ctx.db
      .delete(speakerVoiceprints)
      .where(eq(speakerVoiceprints.speakerId, sp.id))
      .returning();
    for (const p of gone)
      await ctx.record({
        entity: 'speaker_voiceprint',
        entityId: p.id,
        kind: 'delete',
        summary: `Forgot a voiceprint of ${sp.name}`,
        showId: session.showId,
        sessionId,
        before: voiceprintSnapshot(p),
        after: null,
      });
    const erased = await eraseRunVoices(ctx.db, sp.id, gone);
    if (gone.length) transcriptsHost().voiceprintsChanged?.(ctx, session.teamId);
    return { speaker: sp.name, forgotten: gone.length, erased };
  },
});

export const transcriptReviewOp = transcriptOp({
  name: 'transcript.review',
  description:
    'Worklists for checking a transcript, so you need not read all of it. `kind`: ' +
    '"conflicts" — edits that no longer fit after a re-transcription (the words they corrected are not where they were): each with fromText (the words it replaced), toText or speaker (what it made of them) and `now` (what the transcript says there now); fix the spot with transcript_edit if still needed — the conflict itself changes nothing. ' +
    '"lowConfidence" — turns with words the transcriber was unsure of (confidence under `below`, default 0.6; only for transcriptions that report confidence), marked ⟨word?⟩ in `text`, with `doubtful` = how many; most-doubtful turns are typical misheard names and jargon. ' +
    '"unknownSpeakers" — the transcriber\'s speakers nobody has named yet: label, turns, talkSec, firstRef (where they first speak) and a sample line, plus `suggested` { speaker, score } when the voice sounds like an enrolled one; name one with transcript_edit { speakerLabel, speaker }. ' +
    '"suggestedSpeakers" — only those unnamed speakers whose voice matched an enrolled voice below the auto-apply threshold (score 0–1; matches above it are named automatically): listen at firstRef or read the sample, then confirm with transcript_edit { speakerLabel, speaker: <the suggested name> } or name whoever it really is. ' +
    'Optional fromSec/toSec narrow conflicts and lowConfidence to that time range (seconds from session start). Returns `{ kind, total, conflicts? | lines? | speakers? }`, at most `limit` items (default 100).',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { sessionId, kind, below, fromSec, toSec, limit }) {
    await requireSource(ctx, sessionId, 'read');
    await ensureMigrated(ctx.db, sessionId);
    if (kind === 'conflicts') {
      const rows = (await loadEdits(ctx.db, sessionId)).filter(
        (e) =>
          e.status === 'conflict' &&
          (fromSec === undefined || e.endSec >= fromSec) &&
          (toSec === undefined || e.startSec <= toSec),
      );
      const { lanes } = await resolvedWords(ctx.db, sessionId);
      return {
        kind,
        total: rows.length,
        conflicts: rows.slice(0, limit).map((e) => {
          const words = lanes.get(e.lane) ?? [];
          const [a, b] = wordsIn(words, e.startSec - 1, e.endSec + 1);
          return {
            ...toEditInfo(e),
            now: words
              .slice(a, b)
              .map((w) => w.w)
              .join(' '),
          };
        }),
      };
    }
    if (kind === 'lowConfidence') {
      const doubtful = sql<number>`(select count(*)::int from jsonb_array_elements(${ts.words}) w where (w->>'c')::float8 < ${below})`;
      const where = and(
        rangeWhere(sessionId, fromSec, toSec),
        sql`exists (select 1 from jsonb_array_elements(${ts.words}) w where (w->>'c')::float8 < ${below})`,
      );
      const [{ total } = { total: 0 }] = await ctx.db
        .select({ total: sql<number>`count(*)::int` })
        .from(ts)
        .where(where);
      const rows = await ctx.db
        .select({ row: ts, doubtful })
        .from(ts)
        .where(where)
        .orderBy(asc(ts.startSec))
        .limit(limit);
      return {
        kind,
        total,
        lines: rows.map(({ row, doubtful: n }) => ({
          ...toTranscriptLine(row),
          text: turnText(row, below),
          doubtful: n,
        })),
      };
    }
    // Voiceprint suggestions by speaker key (the cluster's key while it is unnamed).
    const suggestions = new Map(
      (
        await ctx.db
          .select({
            runId: sessionSpeakers.runId,
            cluster: sessionSpeakers.cluster,
            speaker: speakers.name,
            score: sessionSpeakers.score,
          })
          .from(sessionSpeakers)
          .innerJoin(speakers, eq(speakers.id, sessionSpeakers.speakerId))
          .where(
            and(eq(sessionSpeakers.sessionId, sessionId), eq(sessionSpeakers.source, 'suggested')),
          )
      ).map((m) => [
        `r:${m.runId}:${m.cluster}`,
        { speaker: m.speaker, score: Math.round((m.score ?? 0) * 100) / 100 },
      ]),
    );
    // One entry per transcriber speaker (a recording's cluster), even when two share a label.
    const all = await ctx.db
      .select({
        key: ts.speakerKey,
        label: sql<string>`min(${ts.speaker})`,
        turns: sql<number>`count(*)::int`,
        talkSec: sql<number>`round(sum(${ts.endSec} - ${ts.startSec})::numeric, 1)::float8`,
        first: sql<number>`min(${ts.startSec})::float8`,
      })
      .from(ts)
      .where(and(eq(ts.sessionId, sessionId), sql`${ts.speakerKey} like 'r:%'`))
      .groupBy(ts.speakerKey)
      .orderBy(sql`sum(${ts.endSec} - ${ts.startSec}) desc`);
    const rows =
      kind === 'suggestedSpeakers' ? all.filter((r) => suggestions.has(r.key ?? '')) : all;
    const out = [];
    for (const r of rows.slice(0, limit)) {
      const [first] = await ctx.db
        .select({ text: ts.text })
        .from(ts)
        .where(and(eq(ts.sessionId, sessionId), eq(ts.speakerKey, r.key)))
        .orderBy(sql`length(${ts.text}) desc`)
        .limit(1);
      out.push({
        label: r.label,
        turns: r.turns,
        talkSec: r.talkSec,
        firstRef: refOf(r.first),
        sample: clip(first?.text ?? '', 160),
        ...(suggestions.has(r.key ?? '') ? { suggested: suggestions.get(r.key ?? '')! } : {}),
      });
    }
    return { kind, total: rows.length, speakers: out };
  },
});

// ── Runs ──────────────────────────────────────────────────────────────────────────────────────

type RunRow = typeof sttRuns.$inferSelect;

export function toRunInfo(r: RunRow) {
  return {
    id: r.id,
    audioSegmentId: r.audioSegmentId,
    kind: r.kind,
    model: r.model,
    modelVersion: r.modelVersion,
    status: r.status,
    active: r.active,
    createdAt: iso(r.createdAt)!,
    stats: r.stats,
  };
}

export const transcriptRunsOp = transcriptOp({
  name: 'transcript.runs',
  description:
    'The transcriptions (STT runs) of a session, newest first: each recording can have several (every media_retranscribe adds one; transcript_import adds an "imported" one), and one per recording is `active` — the one the transcript is built from. Each run: id, audioSegmentId (null: a session-level import), kind (final, chunk = near-live provisional, imported), model, modelVersion, active, createdAt and stats { words, speakers, meanConf (null when the model gives no confidence), durationSec }. Switch with transcript_setActiveRun. Runs are never edited; corrections are transcript_edit edits on top.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { sessionId }) {
    await requireSource(ctx, sessionId, 'read');
    await ensureMigrated(ctx.db, sessionId);
    const rows = await ctx.db
      .select()
      .from(sttRuns)
      .where(eq(sttRuns.sessionId, sessionId))
      .orderBy(sql`${sttRuns.createdAt} desc`, asc(sttRuns.id));
    return rows.map(toRunInfo);
  },
});

/** Record a run switch (undo: the previous run becomes active again). */
export async function recordRunSwitch(
  ctx: Ctx,
  session: SessionRow,
  run: RunRow,
  previousRunId: string | null,
  kind: 'create' | 'update',
  summary: string,
) {
  await ctx.record({
    entity: 'stt_run',
    entityId: run.id,
    kind,
    summary,
    showId: session.showId,
    sessionId: session.id,
    before: { activeRunId: previousRunId },
    after: { activeRunId: run.id },
  });
}

export const transcriptSetActiveRunOp = transcriptOp({
  name: 'transcript.setActiveRun',
  description:
    'Make a run (id from transcript_runs) the active transcription of its recording, e.g. to go back to an earlier transcription. Every edit of the session is re-anchored onto it: edits whose words are found again (also when the timing moved a little) are re-applied, edits the run already gets right become \'satisfied\', and the rest become conflicts (listed by transcript_review kind "conflicts"; nothing is applied blindly). The speaker names of the previous run carry over to its voices where they overlap in time. Undo with changes_revert (or call again with previousRunId). Returns `{ run, previousRunId, applied, conflict, satisfied }`.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { runId }) {
    const [run] = await ctx.db.select().from(sttRuns).where(eq(sttRuns.id, runId));
    if (!run) throw notFound('Run');
    const session = await requireSource(ctx, run.sessionId, 'write');
    if (run.status !== 'done') throw conflict('That run has not finished.');
    await lockLiveTranscript(ctx.db, session.id);
    const res = await activateRun(ctx.db, run);
    if (res.previousRunId !== run.id)
      await recordRunSwitch(
        ctx,
        session,
        run,
        res.previousRunId,
        'update',
        `Switched the transcript to run ${run.id} (${run.model})`,
      );
    publishTranscript(ctx, session.id);
    const [now] = await ctx.db.select().from(sttRuns).where(eq(sttRuns.id, runId));
    return {
      run: toRunInfo(now!),
      previousRunId: res.previousRunId,
      applied: res.applied,
      conflict: res.conflict,
      satisfied: res.satisfied,
    };
  },
});

export const transcriptPromoteOp = transcriptOp({
  name: 'transcript.promote',
  description:
    "Teach the show's transcription a correction you keep making, so new transcriptions get it right: `keyTerms` are added to the show's key terms (names and jargon the transcriber should favour; see shows_update keyTerms) and `rules` to the show's transcriptRules (find/replace rules applied to every new transcription; same fields as transcript_replace rules). Duplicates are skipped. It changes the show's settings (undoable with changes_revert), not existing transcripts: apply rules to this session with transcript_replace, and use media_retranscribe to transcribe again with the new key terms (your edits are kept). Needs permission to manage the show. Returns the show's lists after the change.",
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { sessionId, rules, keyTerms }) {
    const session = await requireSource(ctx, sessionId, 'read');
    await host().requireSpace(ctx, session.showId, 'manage');
    const show = await host().transcriptionSettings(ctx.db, session.showId);
    const terms = [...show.keyTerms];
    for (const t of keyTerms ?? [])
      if (!terms.some((x) => x.toLowerCase() === t.toLowerCase())) terms.push(t);
    if (terms.length > MAX_KEY_TERMS || keyTermsChars(terms) > MAX_KEY_TERMS_TOTAL_CHARS)
      throw badRequest(
        `A show keeps at most ${MAX_KEY_TERMS} key terms of ${MAX_KEY_TERMS_TOTAL_CHARS} characters in all; remove some with shows_update first.`,
      );
    const list = [...show.transcriptRules];
    for (const r of rules ?? [])
      if (!list.some((x) => x.find === r.find && x.replace === r.replace))
        list.push(r as TranscriptRule);
    if (rules?.length) await checkRules(ctx.db, list);
    if (list.length > MAX_TRANSCRIPT_RULES)
      throw badRequest(`A show keeps at most ${MAX_TRANSCRIPT_RULES} transcript rules.`);
    await host().setTranscriptionSettings(ctx, session.showId, {
      keyTerms: terms,
      transcriptRules: list,
    });
    // Undoable: changes.revert puts the show's previous lists back.
    await ctx.record({
      entity: 'show_transcription',
      entityId: session.showId,
      kind: 'update',
      summary: `Taught the show ${[
        keyTerms?.length ? `${keyTerms.length} key term${keyTerms.length === 1 ? '' : 's'}` : '',
        rules?.length ? `${rules.length} rule${rules.length === 1 ? '' : 's'}` : '',
      ]
        .filter(Boolean)
        .join(' and ')}`,
      showId: session.showId,
      sessionId: null,
      before: { keyTerms: show.keyTerms, transcriptRules: show.transcriptRules },
      after: { keyTerms: terms, transcriptRules: list },
    });
    return { keyTerms: terms, transcriptRules: list };
  },
});

// ── transcript.import: a transcript from a file instead of transcription (#282) ──

export const transcriptImportOp = transcriptOp({
  name: 'transcript.import',
  description:
    'Load an existing transcript instead of transcribing audio: an SRT or WebVTT subtitle file, or JSON, e.g. for a session imported with transcribe: false, a human-made or third-party transcript, or restoring one. ' +
    '`format: "json"`: `content` is a JSON array (as a string) of `{ startSec, endSec, speaker, text }` (speaker optional). `"srt"` / `"vtt"`: the file text; cue timings `HH:MM:SS,mmm --> HH:MM:SS,mmm` (`.` or `,` before the milliseconds, hours optional), multi-line cues are joined with spaces, formatting tags and VTT NOTE/STYLE blocks are dropped. Speakers come from VTT `<v Name>` tags or a leading label on a cue\'s first line: `Name:`, `>> Name:` or `[Name]` (1-4 words, each capitalised or a number, e.g. "Dana:", "Speaker 1:", "Dr. Jane Smith:"); a cue without one keeps the previous cue\'s speaker. ' +
    "Word timings are interpolated evenly across each cue / item. Empty cues are skipped. The show's transcriptRules are not applied (run transcript_replace without rules afterwards if wanted). " +
    "Times: without `audioSegmentId`, seconds from session start (as in transcript_text) and the transcript belongs to the session as a whole. With `audioSegmentId` (an audio segment id from media_list), times are seconds from the start of that recording (as in a subtitle file made from it); it becomes that recording's transcript and the recording is marked transcribed. " +
    'The import is stored as a new transcription run ("imported", see transcript_runs) and becomes the active one; existing edits (transcript_edit) are re-anchored onto it like after a re-transcription (those whose words are not found become conflicts, see transcript_review). `mode` (required): `"replace"` — the import alone replaces the recording\'s (or the session-level) transcript; `"append"` — its lines are added to the current one (overlapping times are not checked). The run it replaces is kept (transcript_setActiveRun switches back). ' +
    'Refused (conflict) while a transcription of that recording (with audioSegmentId) or of the session (without) is queued or running; wait with jobs_list first. A later media_retranscribe makes a new run for that recording, never for the session-level transcript. ' +
    'Limits (bad_request, nothing written): content up to 5,000,000 characters and 10,000 lines, text up to 20,000 characters and speaker up to 80 per line, endSec not before startSec; parse errors name the line (SRT/VTT) or item index (JSON). ' +
    "Afterwards the session's transcriptStatus is done (session-level import, or every recording transcribed). Undo: changes_revertGroup(groupId) puts the previous transcript back (and the recording's status). " +
    'Returns `{ mode, imported, removed, runId, startSec, endSec, speakers, groupId, transcriptStatus }` (imported: lines; removed: words of the transcript replaced; startSec/endSec: seconds from session start spanned by the import).',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { sessionId, audioSegmentId, format, content, mode }) {
    const session = await requireSource(ctx, sessionId, 'write');
    await ensureMigrated(ctx.db, sessionId);
    await lockLiveTranscript(ctx.db, sessionId);
    const target = await host().prepareImport(ctx, session, audioSegmentId ?? null);
    const offset = target.offsetSec;

    const parsed = parseTranscript(format, content);
    const current = await activeRun(ctx.db, sessionId, audioSegmentId ?? null);
    const added = linesToRun(`import/${format}`, parsed);
    const run = mode === 'append' && current ? appendRun(current, added) : added;
    const row = await insertRun(ctx.db, {
      sessionId,
      audioSegmentId: audioSegmentId ?? null,
      kind: 'imported',
      run,
      createdBy: ctx.actor.user.id,
    });
    const res = await activateRun(ctx.db, row);
    await recordRunSwitch(
      ctx,
      session,
      row,
      res.previousRunId,
      'create',
      `Imported a transcript (${format}, ${parsed.length} lines)${target.label ? ` for ${target.label}` : ''}`,
    );
    publishTranscript(ctx, sessionId);
    const transcriptStatus = await host().importDone(ctx, sessionId, audioSegmentId ?? null);
    return {
      mode,
      imported: parsed.length,
      removed: mode === 'replace' && current ? current.words.text.length : 0,
      runId: row.id,
      startSec: Math.min(...parsed.map((r) => r.startSec)) + offset,
      endSec: Math.max(...parsed.map((r) => r.endSec)) + offset,
      speakers: [...new Set(parsed.map((r) => r.speaker).filter(Boolean))],
      groupId: ctx.groupId,
      transcriptStatus,
    };
  },
});

// Embeddings for search by meaning (moments.search) and for matching YouTube comments without
// a timestamp to the stretch of transcript they describe. The model runs outside the app behind
// an OpenAI-compatible endpoint (EMBED_URL; Ollama locally). It only turns text into vectors.

import { embed, textHash } from '@nrvo/kernel-pg';
import { env } from '../env.ts';

// The client (endpoint, batching, normalization) is the kernel's; this file adds AutoLogger's
// instructions and transcript windows.
export { textHash, vectorLiteral } from '@nrvo/kernel-pg';

/** What a text is, which picks its instruction (Qwen3-Embedding is instruction-aware on queries). */
export type EmbedKind = 'passage' | 'query' | 'comment' | 'reaction';

const INSTRUCT: Record<Exclude<EmbedKind, 'passage'>, string> = {
  query:
    "Given a fan's description of a podcast moment, retrieve the transcript passage where it happens",
  comment:
    'Given a viewer comment on a podcast episode, retrieve the transcript passage the comment is reacting to',
  reaction:
    'Classify the reaction in a viewer comment on a podcast episode: enjoying a moment, complaining, or talking about the video in general',
};

/** Characters of one text at most (a window is ~1,500; comments are capped too). */
export const EMBED_MAX_CHARS = 6000;

export function embedInput(kind: EmbedKind, text: string): string {
  const t = text.slice(0, EMBED_MAX_CHARS);
  return kind === 'passage' ? t : `Instruct: ${INSTRUCT[kind]}\nQuery: ${t}`;
}

/** Unit-length vectors (cosine = dot product), in input order. */
export function embedTexts(kind: EmbedKind, texts: string[]): Promise<number[][]> {
  return embed(texts.map((t) => embedInput(kind, t)));
}

/** Window length and step, seconds. */
export const WINDOW_SEC = 90;
export const WINDOW_STEP_SEC = 30;

export interface WindowSegment {
  startSec: number;
  endSec: number;
  speaker: string;
  text: string;
}

export interface TranscriptWindow {
  startSec: number;
  endSec: number;
  /** The transcript lines ("Speaker: words"): what is stored and shown. */
  text: string;
  /** Where the window sits (show, session, chapter), prepended when embedding; '' without context. */
  header: string;
  /** What is embedded: header and text. */
  input: string;
  /** Of `input` (and the model): a header change re-embeds the window. */
  hash: string;
}

/** What a session's windows are about, from its metadata (no model involved). */
export interface WindowContext {
  show: string;
  sessionTitle: string;
  /** Episode date, else the session's creation date (YYYY-MM-DD). */
  date: string | null;
  /** Level-1 topics (chapters), in time order; endSec null for a zero-length topic (runs to the next). */
  topics: { startSec: number; endSec: number | null; title: string; summary: string }[];
}

/** A chapter summary up to this long goes into the header; longer ones are left out. */
export const HEADER_SUMMARY_MAX = 200;

/** The level-1 topic covering a time (a zero-length topic runs until the next one starts). */
function topicAt(topics: WindowContext['topics'], sec: number) {
  let hit: WindowContext['topics'][number] | undefined;
  topics.forEach((t, i) => {
    const end =
      t.endSec && t.endSec > t.startSec ? t.endSec : (topics[i + 1]?.startSec ?? Infinity);
    if (t.startSec <= sec && sec < end) hit = t;
  });
  return hit;
}

/**
 * A short header placing a window: "Show — Session title (date)" and, when a chapter covers the
 * window's middle, "Topic: title — summary" (summary only when short). Embedded with the window
 * so a question about an episode or a chapter finds its passages.
 */
export function windowHeader(ctx: WindowContext, startSec: number, endSec: number): string {
  const lines = [`${ctx.show} — ${ctx.sessionTitle}${ctx.date ? ` (${ctx.date})` : ''}`.trim()];
  const topic = topicAt(ctx.topics, (startSec + endSec) / 2);
  if (topic) {
    const summary = topic.summary.trim().replace(/\s+/g, ' ');
    lines.push(
      `Topic: ${topic.title.trim()}${summary && summary.length <= HEADER_SUMMARY_MAX ? ` — ${summary}` : ''}`,
    );
  }
  return lines.join('\n');
}

/**
 * Overlapping windows of a transcript (segments in time order): every WINDOW_STEP_SEC, the
 * segments overlapping the next WINDOW_SEC, as "Speaker: text" lines (a speaker's consecutive
 * segments joined). Starts and ends are the first and last segment's, so a window never cuts a
 * line; windows holding the same segments are kept once. With `context`, each window gets a
 * header (windowHeader) that is embedded and hashed with it, but not stored in `text`.
 */
export function buildWindows(
  segments: WindowSegment[],
  model: string,
  context?: WindowContext,
): TranscriptWindow[] {
  const out: TranscriptWindow[] = [];
  if (!segments.length) return out;
  const end = segments.at(-1)!.endSec;
  const seen = new Set<string>();
  let from = 0;
  for (let t = 0; t < end; t += WINDOW_STEP_SEC) {
    while (from < segments.length && segments[from]!.endSec <= t) from++;
    const inside: WindowSegment[] = [];
    for (let i = from; i < segments.length && segments[i]!.startSec < t + WINDOW_SEC; i++)
      inside.push(segments[i]!);
    if (!inside.length) continue;
    const key = `${inside[0]!.startSec}-${inside.length}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const lines: string[] = [];
    let speaker: string | null = null;
    for (const s of inside) {
      const words = s.text.trim();
      if (!words) continue;
      if (s.speaker === speaker) lines[lines.length - 1] += ` ${words}`;
      else lines.push(`${s.speaker || 'Unknown'}: ${words}`);
      speaker = s.speaker;
    }
    if (!lines.length) continue;
    const startSec = inside[0]!.startSec;
    const endSec = Math.max(...inside.map((s) => s.endSec));
    const header = context ? windowHeader(context, startSec, endSec) : '';
    // The stored text keeps its full length; embedInput trims what is sent to the model.
    const text = lines.join('\n').slice(0, EMBED_MAX_CHARS);
    const input = header ? `${header}\n\n${text}` : text;
    out.push({ startSec, endSec, text, header, input, hash: textHash(model, input) });
  }
  return out;
}

/**
 * A comment without a timestamp is matched to its best window only when it clearly points at
 * one: cosine at least MATCH_MIN_SCORE, and at least MATCH_MIN_MARGIN above the best window
 * that does not overlap it (praise for a guest scores about the same everywhere they talk).
 * Tuned on Qwen3-Embedding-4B against comments that do carry a timestamp (16 of 16 right).
 */
export const MATCH_MIN_SCORE = 0.5;
export const MATCH_MIN_MARGIN = 0.05;
/**
 * Windows starting this early take no comments: the opening introduces the guest and the
 * episode, so comments about the whole episode ("is this Tom Talks?", "love Roseanne") would
 * pile up there as a false hotspot.
 */
export const MATCH_SKIP_START_SEC = 60;

export type Reaction = 'enjoyed' | 'complaint' | 'other';

/**
 * Example comments per reaction, embedded with the `reaction` instruction: a comment takes the
 * reaction of the examples it is closest to (its best match per reaction), when that is at least
 * REACTION_MARGIN above the next; else `other`. "general" (the video, the channel, views, asking
 * for guests) only competes, so praise for the whole episode is not counted as enjoying a moment.
 * Tuned by reading 400 comments of run 7 YMH: complaints ("so boring", "skipping this") come out
 * cleanly; the line between enjoying a moment and talking in general is loose.
 */
const REACTION_EXAMPLES: Record<Reaction | 'general', string[]> = {
  enjoyed: [
    'I was dying laughing at this part',
    'This had me crying 😂😂',
    'funniest moment of the episode',
    'lmao when he said that',
    'This is the best story ever',
    'I love this so much',
    'legendary bit',
    'I can relate to this so hard',
    'that was so wholesome',
    'He killed it with that joke',
  ],
  complaint: [
    'This part was so boring',
    'skip this segment, terrible',
    'worst episode ever',
    'I had to turn it off',
    'this guest was annoying',
    'nobody cares about this, move on',
    'the audio is terrible',
    'too many ads',
    'unwatchable',
    'this was painful to listen to',
  ],
  general: [
    'Who else is watching in 2024?',
    'just clicked for the comments',
    'only 7k views in 4 hours?',
    'first!',
    'when is the next episode coming out',
    'please have this guest on again',
    'love the channel, been a fan for years',
    'Great episode guys',
    'here before 1k views',
    'anyone know the song at the start?',
  ],
  other: [],
};
const REACTION_MARGIN = 0.04;
const examples = new Map<string, { label: string; vectors: number[][] }[]>();

const dot = (a: number[], b: number[]) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
};

/** Each comment's reaction (see REACTION_EXAMPLES), in input order. */
export async function classifyReactions(texts: string[]): Promise<Reaction[]> {
  if (!texts.length) return [];
  let ex = examples.get(env.embed.model);
  if (!ex) {
    const labels = Object.entries(REACTION_EXAMPLES).filter(([, list]) => list.length);
    const vectors = await embedTexts(
      'reaction',
      labels.flatMap(([, list]) => list),
    );
    let i = 0;
    ex = labels.map(([label, list]) => ({ label, vectors: list.map(() => vectors[i++]!) }));
    examples.set(env.embed.model, ex);
  }
  const known = ex;
  // Judged on the words alone: "5:24 Solid opener." is "Solid opener."; a bare timestamp is other.
  const words = texts.map((t) => t.replace(TIMESTAMP, ' ').replace(/\s+/g, ' ').trim());
  const todo = words.flatMap((w, i) =>
    /\p{L}.*\p{L}|\p{Extended_Pictographic}/u.test(w) ? [i] : [],
  );
  const vectors = await embedTexts(
    'reaction',
    todo.map((i) => words[i]!),
  );
  const out = texts.map((): Reaction => 'other');
  todo.forEach((i, k) => {
    out[i] = label(vectors[k]!);
  });
  return out;
  function label(v: number[]): Reaction {
    const [best, next] = known
      .map((e) => ({ label: e.label, score: Math.max(...e.vectors.map((x) => dot(v, x))) }))
      .sort((a, b) => b.score - a.score);
    if (best!.score - next!.score < REACTION_MARGIN) return 'other';
    return best!.label === 'enjoyed' || best!.label === 'complaint' ? best!.label : 'other';
  }
}

/** Video timestamps written in a comment ("1:21:04", "@10:00", "7:45-8:00"). */
const TIMESTAMP =
  /@?\b\d{1,2}(?::\d{2}){1,2}\b(?:\s*(?:-|–|to)\s*:?\s*(?:\d{1,2}(?::\d{2}){0,2}\b)?)?/g;

// Find where a short clip (a YouTube Short) was cut from: align its caption words with the timed
// words of a show's episodes. Pure; clip-eval.ts feeds it. Method and thresholds:
// apps/autologger/docs/developers/clip-eval.md.

/** Word n-grams the alignment votes with. */
const N = 3;
/** An n-gram seen more often than this across the episodes ties too much to vote. */
const COMMON = 40;
/** Hits further apart than this many episode words start a new range (a jump cut). */
const GAP_WORDS = 25;
/** A range needs this many distinct n-gram hits. */
const MIN_RUN_HITS = 3;
/** A range farther than this many words from the clip's main range is a stray match. */
const NEAR_WORDS = 1500;
/** The ranges must explain at least this share of the clip's n-grams. */
export const MIN_COVER = 0.25;

export interface TimedWords {
  sessionId: string;
  /** Normalised words (normWord) with their start and end, seconds from the session start. */
  words: string[];
  starts: number[];
  ends: number[];
}

export interface ClipMatch {
  sessionId: string;
  /** In clip order; one per stretch of the episode the clip uses. */
  ranges: { startSec: number; endSec: number }[];
  /** Share of the clip's n-grams the ranges explain. */
  cover: number;
}

/** Lowercase letters, digits and inner apostrophes; '' for a word with none. */
export function normWord(w: string): string {
  return w
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^a-z0-9']/g, '')
    .replace(/^'+|'+$/g, '');
}

type Hit = { s: number; at: number; clipAt: number };

/** An index of the episodes' n-grams, built once for many clips. */
export function indexEpisodes(episodes: TimedWords[]) {
  const index = new Map<string, Hit[]>();
  episodes.forEach((ep, s) => {
    for (let i = 0; i + N <= ep.words.length; i++) {
      const key = ep.words.slice(i, i + N).join(' ');
      const list = index.get(key);
      if (!list) index.set(key, [{ s, at: i, clipAt: 0 }]);
      else if (list.length <= COMMON) list.push({ s, at: i, clipAt: 0 });
    }
  });
  for (const [k, v] of index) if (v.length > COMMON) index.delete(k);
  return { episodes, index };
}

/**
 * The episode a clip was cut from and its ranges there, or null when no episode explains at
 * least MIN_COVER of it. A clip comes from one episode: runs elsewhere (a stock phrase such as the
 * outro) are dropped, and so are runs far from its main one.
 */
export function matchClip(
  { episodes, index }: ReturnType<typeof indexEpisodes>,
  clipWords: string[],
): ClipMatch | null {
  const words = clipWords.map(normWord).filter(Boolean);
  const grams = words.length - N + 1;
  if (grams < 1) return null;
  const bySession = new Map<number, Hit[]>();
  for (let j = 0; j < grams; j++)
    for (const h of index.get(words.slice(j, j + N).join(' ')) ?? []) {
      const list = bySession.get(h.s) ?? [];
      list.push({ ...h, clipAt: j });
      bySession.set(h.s, list);
    }
  // Runs: per episode, hits in episode order, split where they jump.
  const runs: Hit[][] = [];
  for (const hits of bySession.values()) {
    hits.sort((a, b) => a.at - b.at);
    let cur = [hits[0]!];
    for (const h of hits.slice(1)) {
      if (h.at - cur[cur.length - 1]!.at > GAP_WORDS) {
        runs.push(cur);
        cur = [h];
      } else cur.push(h);
    }
    runs.push(cur);
  }
  const explains = (r: Hit[]) => new Set(r.map((h) => h.clipAt));
  const strong = runs
    .filter((r) => explains(r).size >= MIN_RUN_HITS)
    .sort((a, b) => explains(b).size - explains(a).size);
  // Greedy: the best runs first, each explaining enough of the clip not yet explained.
  const used = new Set<number>();
  const chosen: Hit[][] = [];
  for (const r of strong) {
    const fresh = [...explains(r)].filter((j) => !used.has(j));
    if (fresh.length >= MIN_RUN_HITS) {
      chosen.push(r);
      for (const j of fresh) used.add(j);
    }
  }
  if (!chosen.length) return null;
  const per = new Map<number, Set<number>>();
  for (const r of chosen) {
    const set = per.get(r[0]!.s) ?? new Set<number>();
    for (const j of explains(r)) set.add(j);
    per.set(r[0]!.s, set);
  }
  const main = [...per].sort((a, b) => b[1].size - a[1].size)[0]![0];
  const mine = chosen.filter((r) => r[0]!.s === main);
  const big = mine.reduce((a, b) => (explains(b).size > explains(a).size ? b : a));
  const lo = Math.min(...big.map((h) => h.at));
  const hi = Math.max(...big.map((h) => h.at));
  const kept = mine.filter(
    (r) =>
      Math.min(...r.map((h) => h.at)) <= hi + NEAR_WORDS &&
      Math.max(...r.map((h) => h.at)) >= lo - NEAR_WORDS,
  );
  const explained = new Set(kept.flatMap((r) => [...explains(r)]));
  const cover = explained.size / grams;
  if (cover < MIN_COVER) return null;
  const ep = episodes[main]!;
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return {
    sessionId: ep.sessionId,
    ranges: kept
      .map((r) => ({
        clipAt: Math.min(...r.map((h) => h.clipAt)),
        startSec: r2(ep.starts[Math.min(...r.map((h) => h.at))]!),
        endSec: r2(ep.ends[Math.max(...r.map((h) => h.at)) + N - 1]!),
      }))
      .sort((a, b) => a.clipAt - b.clipAt)
      .map(({ startSec, endSec }) => ({ startSec, endSec })),
    cover: Math.round(cover * 1000) / 1000,
  };
}

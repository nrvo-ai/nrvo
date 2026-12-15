// The vocabulary profile Study sends to the stt service, one per space (profile id = space id),
// and the per-job session terms. Its terms are the names a space's talks are likely to say, found
// the way apps/stt/docs/profiles.md recommends: capitalized words and runs that are not sentence
// starts and whose lower-case form the space's own text does not use ("Claude", "Managed Agents",
// "Datadog"; not "Because", "Build", "Data"). Sources: claims, page titles and aliases, document
// titles. A page title or alias goes in whole only when it reads as a name ("Claude Code",
// "Model Context Protocol"), at weight 2; other names weigh 1 to 2 by how often the space
// mentions them, so the most frequent come first (the accurate model reads only the first 150).
// Sent only to the self-hosted service at STT_URL, PUT only when its content changed.

import { documents } from '@nrvo/documents/schema';
import type { Db, DbOrTx } from '@nrvo/kernel-pg';
import { wikiClaims, wikiPages } from '@nrvo/knowledge/schema';
import { mergeTerms, profileHash, profileSpeakers, type SttClient } from '@nrvo/transcripts';
import type { SttProfile } from '@nrvo/transcripts/contract';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { recordings, spaces, sttProfiles } from './schema.ts';

type Term = SttProfile['vocabulary'][number];

/** A capitalized word or run of up to three ("Model Context Protocol", "Claude", "OWASP"). */
const PROPER_RUN =
  /\b([A-Z][\p{L}\p{N}'’.-]*[\p{L}\p{N}](?:\s+[A-Z][\p{L}\p{N}'’.-]*[\p{L}\p{N}]){0,2})/gu;

/** Capitalized words that are not names (sentence starts, common words). */
const COMMON = new Set(
  (
    'a an and are as at be but by can do for from has have how if in into is it its not of on or ' +
    'our the their then there these they this to use uses using was we what when where which who ' +
    'why will with you your always never avoid prefer keep make when each every one two all most ' +
    'more less some many first new best good talk talks lecture part ' +
    'guide overview introduction summary claims notes'
  ).split(/\s+/),
);

const WORD = /[\p{L}][\p{L}\p{N}'’-]*/gu;

/** "Because", "Agents": capitalized, the rest lower case. Not "MCP", "OpenAI", "GPT-5". */
const plainCap = (w: string) => /^\p{Lu}[\p{Ll}'’-]*$/u.test(w);

/** A token's word without surrounding punctuation; '' for code, URLs and ids ("claude.ai"). */
function bare(token: string): string {
  const w = token.replace(/^[("“'‘[]+/, '').replace(/[.,;:!?)"”'’\]]+$/, '');
  return /^[\p{L}][\p{L}'’-]*$/u.test(w) ? w : '';
}

const atStart = (before: string) => before === '' || /[.!?:;|—–("“]$/.test(before);

/** Title Case text (a document title): at most one word of four letters or more in lower case. */
function titleCase(text: string): boolean {
  const long = [...text.matchAll(WORD)].map((m) => m[0]).filter((w) => w.length >= 4);
  const lower = long.filter((w) => /^\p{Ll}/u.test(w)).length;
  return long.length >= 2 && lower <= 1 && lower / long.length <= 0.25;
}

/**
 * How often a space writes each word in lower case and capitalized mid-sentence, after a word
 * that is not capitalized ("uses Claude to"). A word is ordinary when lower case is at least as frequent ("because", "data"; not
 * "Claude", which a CLI example writes as `claude -p` once among hundreds of "Claude"). Counts
 * come from sentence-case text only: Title Case titles say nothing about which words are names.
 */
export type Usage = { lower: Map<string, number>; mid: Map<string, number> };

const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
const possessive = (w: string) => w.replace(/['’]s$/u, '');
const key = (w: string) =>
  possessive(w)
    .toLowerCase()
    .replace(/[.’']+$/, '');

export function wordUsage(texts: Iterable<string>): Usage {
  const lower = new Map<string, number>();
  const mid = new Map<string, number>();
  for (const t of texts) {
    if (titleCase(t)) continue;
    let prev = '';
    for (const token of t.split(/\s+/)) {
      const w = bare(token);
      if (w && /^\p{Ll}/u.test(w)) bump(lower, key(w));
      // Only the first word of a capitalized run: "Code" in "Claude Code" names nothing alone.
      else if (
        w &&
        plainCap(possessive(w)) &&
        /^[^\p{Lu}]/u.test(prev) &&
        !/[.!?:;|—–("“]$/.test(prev)
      )
        bump(mid, key(w));
      if (token) prev = token;
    }
  }
  return { lower, mid };
}

/** An ordinary word of the space: common, or written in lower case at least as often. */
function isOrdinary(w: string, u: Usage): boolean {
  const k = key(w);
  if (COMMON.has(k)) return true;
  if (!plainCap(possessive(w))) return false;
  const lo = u.lower.get(k) ?? 0;
  return lo > 0 && lo >= (u.mid.get(k) ?? 0);
}

/** A word that names something: an acronym or inner capital ("MCP", "OpenAI"), or a word the
 * space writes capitalized mid-sentence more often than in lower case ("Claude"). A hyphenated
 * word names something when one of its parts does ("Claude-built", "LLM-based"). */
function naming(w: string, u: Usage): boolean {
  const parts = possessive(w).split('-').filter(Boolean);
  if (parts.length > 1) return parts.some((p) => /^\p{Lu}/u.test(p) && naming(p, u));
  const k = key(w);
  if (COMMON.has(k)) return false;
  if (!plainCap(possessive(w))) return /\p{Lu}/u.test(w);
  return (u.mid.get(k) ?? 0) > (u.lower.get(k) ?? 0);
}

/**
 * Names in a text: capitalized runs, at least 2 characters, ending at a possessive (without it). A run
 * at a sentence start loses its leading words until one that names something (`naming`); in a
 * Title Case text so does a single word or a run of only ordinary words; elsewhere a run is a
 * name unless it is one ordinary word.
 */
export function namesIn(text: string, usage: Usage = wordUsage([text])): string[] {
  const out: string[] = [];
  const titled = titleCase(text);
  for (const m of text.matchAll(PROPER_RUN)) {
    const words = m[1]!.split(/\s+/);
    if (titled) while (words.length && COMMON.has(words[0]!.toLowerCase())) words.shift();
    // In a title, a run of two or more words is a name unless all of them are ordinary words
    // ("Model Context Protocol" in a new space; not "Building Effective Agents").
    if (titled && words.length >= 2 && !words.every((w) => isOrdinary(w, usage))) {
      // keep it
    } else if (titled || atStart(text.slice(0, m.index).trimEnd())) {
      while (words.length && !naming(words[0]!, usage)) words.shift();
    } else {
      while (words.length && COMMON.has(words[0]!.toLowerCase())) words.shift();
      if (words.length === 1 && isOrdinary(words[0]!, usage)) continue;
    }
    // A possessive ends the name: "Anthropic's Researchers" → "Anthropic".
    const own = words.findIndex((w) => possessive(w) !== w);
    if (own >= 0) words.splice(own + 1);
    if (!words.length) continue;
    words[words.length - 1] = possessive(words[words.length - 1]!);
    const name = words.join(' ').replace(/[.’']+$/, '');
    if (name.length >= 2) out.push(name);
  }
  return out;
}

/** A page title or alias that is itself a name: ≤ 4 words, each capitalized, one naming. */
function titleIsName(t: string, usage: Usage): boolean {
  const ws = t.trim().split(/\s+/);
  if (ws.length > 4 || !ws.every((w) => /^[\p{Lu}\p{N}]/u.test(w) || !/\p{L}/u.test(w)))
    return false;
  return namesIn(t, usage).join(' ') === t.trim();
}

/** The space's text a profile is built from. */
async function spaceText(db: DbOrTx, spaceId: string) {
  const pages = await db
    .select({ id: wikiPages.id, title: wikiPages.title, aliases: wikiPages.aliases })
    .from(wikiPages)
    .where(and(eq(wikiPages.showId, spaceId), isNull(wikiPages.deletedAt)))
    .orderBy(wikiPages.id);
  const claims = pages.length
    ? await db
        .select({ text: wikiClaims.text })
        .from(wikiClaims)
        .where(
          inArray(
            wikiClaims.pageId,
            pages.map((p) => p.id),
          ),
        )
        .orderBy(wikiClaims.pageId, wikiClaims.anchor)
    : [];
  const docs = await db
    .select({ title: documents.title })
    .from(documents)
    .where(and(eq(documents.spaceId, spaceId), eq(documents.status, 'approved')))
    .orderBy(documents.id);
  const titles = pages.flatMap((p) => [p.title, ...p.aliases]);
  const prose = [...claims.map((c) => c.text), ...docs.map((d) => d.title ?? '')];
  return { titles, prose, usage: wordUsage([...titles, ...prose]) };
}

/** The space's profile: names from its claims, page titles and aliases, and document titles. */
export async function buildSpaceProfile(db: DbOrTx, spaceId: string): Promise<SttProfile> {
  const { titles, prose, usage } = await spaceText(db, spaceId);
  const terms: Term[] = [];
  const counts = new Map<string, { term: string; n: number }>();
  const count = (name: string) => {
    const k = name.toLowerCase();
    const c = counts.get(k);
    if (c) c.n++;
    else counts.set(k, { term: name, n: 1 });
  };
  for (const t of titles)
    if (titleIsName(t, usage)) terms.push({ term: t.trim(), weight: 2 });
    else namesIn(t, usage).forEach(count);
  for (const text of prose) namesIn(text, usage).forEach(count);
  // 1 mention → 1, 10 → 1.5, 100 or more → 2 (one decimal, so small changes keep the hash).
  for (const { term, n } of counts.values())
    terms.push({ term, weight: Math.round(10 + Math.min(10, 5 * Math.log10(n))) / 10 });
  // The voices the space's team enrolled (recordings_editTranscript with enrollVoice).
  const [space] = await db
    .select({ teamId: spaces.teamId })
    .from(spaces)
    .where(eq(spaces.id, spaceId));
  return {
    vocabulary: mergeTerms(terms).slice(0, 2000),
    speakers: space ? await profileSpeakers(db, space.teamId) : [],
    corrections: [],
    rules: [],
  };
}

/** Per job: the recording's key terms (or a one-off list), then names in its title. */
export async function sessionTermsFor(
  db: DbOrTx,
  recordingId: string,
  override?: string[],
): Promise<string[]> {
  const [r] = await db
    .select({ title: recordings.title, keyTerms: recordings.keyTerms, spaceId: recordings.spaceId })
    .from(recordings)
    .where(eq(recordings.id, recordingId));
  if (!r) return override ?? [];
  // The space's word usage tells names from ordinary words in the title (one scan per job).
  const { usage } = r.title.trim() ? await spaceText(db, r.spaceId) : { usage: wordUsage([]) };
  const seen = new Set<string>();
  return [...(override ?? r.keyTerms), ...namesIn(r.title, usage)]
    .filter((t) => {
      const k = t.toLowerCase();
      if (!t || t.length > 50 || seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 200);
}

/**
 * Make sure the service has the space's current profile; returns its version. Resends only when
 * its content changed since the last sync (or `force`, after profile_not_found/profile_stale).
 */
export async function syncSpaceProfile(
  db: Db,
  client: SttClient,
  spaceId: string,
  force = false,
): Promise<{ version: number; terms: number }> {
  const profile = await db.transaction(async (tx) => {
    await tx.execute(sql.raw(`set local statement_timeout = '30s'`));
    return buildSpaceProfile(tx, spaceId);
  });
  const hash = profileHash(profile);
  const [prev] = await db.select().from(sttProfiles).where(eq(sttProfiles.profileId, spaceId));
  if (prev && prev.hash === hash && !force) return { version: prev.version, terms: prev.terms };
  const version = await client.putProfile(spaceId, profile);
  const terms = profile.vocabulary.length;
  await db
    .insert(sttProfiles)
    .values({ profileId: spaceId, version, hash, terms })
    .onConflictDoUpdate({
      target: sttProfiles.profileId,
      set: { version, hash, terms, syncedAt: new Date() },
    });
  return { version, terms };
}

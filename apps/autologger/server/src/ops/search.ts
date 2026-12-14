import type { CompactSearch, CompactSearchHit, SearchHit } from '@autologger/contract';
import { badRequest, COMPACT_MAX_CHARS, defineOp } from '@nrvo/kernel-pg';
import { sql } from 'drizzle-orm';
import {
  memberTeamCondition,
  readableShowCondition,
  requireSession,
  requireShow,
  requireTeamRole,
} from '../core/authz.ts';

/** Reciprocal rank fusion constant: how fast a kind's later hits fall behind its first ones. */
const RRF_K = 60;
/**
 * Which kind goes first among hits at the same position in their kinds' lists (a tie-break only:
 * a weight on the score would let one kind with many matches, such as session titles, fill a
 * whole page before the best line or event).
 */
const KIND_ORDER: SearchHit['kind'][] = [
  'session',
  'topic',
  'wiki',
  'event',
  'transcript',
  'comment',
];

defineOp({
  name: 'search',
  description:
    'Full-text search across everything you can access: events, transcript lines, topics, wiki pages (team wiki pages too: showId null, teamId set, showName the team\'s name) and sessions. YouTube comments (media_importComments) are searched only when kinds includes "comment": a comment hit\'s id is YouTube\'s comment id (as in comments_list; unique within a session, so the same video imported into two sessions gives two hits with the same id — tell them apart by sessionId), atSec its first video timestamp (null when it has none), title says who wrote it and its likes; comments_list has more filters and hotspots. Narrow by team (teamId from teams_list: its shows and team wiki — without it, every team you belong to is searched), show (its team\'s wiki pages included), session or kinds. Hits carry sessionId and atSec so you can jump to the moment (transcript lines and topics also endSec, where they end; null otherwise), plus sessionTitle and sessionDate (episode date, or creation time) to tell sessions apart. Words are matched by English stem ("wonderful" also finds "wonder", "Wonders"), and a phrase in quotes only needs its words in order, not the exact text; for an exact word or phrase in transcripts use transcript_find (substring, or regex \\m…\\M for whole words). Common words (stop words: "just", "what", "it", "is"…) are ignored: a query made only of them matches nothing, and the compact result says so in `note`. Hits come best match first, in a stable order (each kind is ranked on its own and the lists are interleaved, so the best events, lines, topics, pages and sessions all come early); limit defaults to 30 (max 500), so getting exactly `limit` hits means there may be more — narrow by show, session, kinds or more words, raise the limit, or ask for the next page with offset (the number of hits already read). Agents get a compact result by default: `{ hits: [{ kind, id, sessionId, atSec, endSec, title, snippet }], sessions: { <sessionId>: { title, date, show } }, nextOffset }` — fields that would be null are left out, wiki hits carry showId (or teamId and teamName for a team wiki page), snippets are about 15 words, and a page stops early when it reaches about 24000 characters (continue with offset = nextOffset, null when there are no more hits); pass `compact: false` for full hits with session and show fields on each.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { query, teamId, showId, sessionId, kinds, limit, offset, compact }) {
    if (teamId) await requireTeamRole(ctx, teamId, 'member');
    if (showId) {
      const { show } = await requireShow(ctx, showId, 'read');
      if (teamId && show.teamId !== teamId)
        throw badRequest('That show belongs to another team than teamId; pass one or the other.');
    }
    if (sessionId) await requireSession(ctx, sessionId, 'read');
    // Comments are opt-in: they are many and noisy, and would crowd out the session's own data.
    const want = new Set(kinds ?? ['event', 'transcript', 'topic', 'wiki', 'session']);
    const q = sql`websearch_to_tsquery('english', ${query})`;
    // A query of stop words only ("just what it is") becomes an empty tsquery that matches nothing.
    const [{ nodes } = { nodes: 1 }] = await ctx.db.execute<{ nodes: number }>(
      sql`select numnode(${q})::int as nodes`,
    );
    if (Number(nodes) === 0)
      return compact
        ? {
            hits: [],
            sessions: {},
            nextOffset: null,
            note: `"${query}" has only common words (stop words such as "just", "what", "it", "is") that full-text search ignores, so it matches nothing. Add a distinctive word, or find the exact phrase in transcripts with transcript_find (pattern; showId or teamId for many sessions).`,
          }
        : [];
    const scope = (showCol: ReturnType<typeof sql>, sessCol: ReturnType<typeof sql> | null) =>
      sql`${readableShowCondition(ctx, showCol)}
        ${showId ? sql`and ${showCol} = ${showId}` : sql``}
        ${teamId ? sql`and ${showCol} in (select id from shows where team_id = ${teamId})` : sql``}
        ${sessionId ? (sessCol ? sql`and ${sessCol} = ${sessionId}` : sql`and false`) : sql``}`;
    // Episode date when set, else the creation instant — tells apart sessions with the same title.
    const sessionDate = sql`coalesce(s.episode_date::text, to_char(s.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))`;
    const hl = (col: ReturnType<typeof sql>) =>
      compact
        ? sql`ts_headline('english', ${col}, ${q}, 'StartSel=«,StopSel=»,MaxWords=15,MinWords=6,MaxFragments=1')`
        : sql`ts_headline('english', ${col}, ${q}, 'StartSel=«,StopSel=»,MaxWords=24,MinWords=8,MaxFragments=1')`;

    const parts: ReturnType<typeof sql>[] = [];
    if (want.has('event'))
      parts.push(sql`select 'event' as kind, e.id, e.session_id, s.show_id, s.title as session_title, ${sessionDate} as session_date, sh.name as show_name,
        e.category as title, ${hl(sql`e.message || ' ' || coalesce(e.value,'')`)} as snippet,
        greatest(0, (e.timecode_frames - s.start_offset_frames)::float / s.frame_rate) as at_sec, null::float as end_sec, ts_rank(e.search, ${q}) as rank, null::text as team_id
        from events e join sessions s on s.id = e.session_id join shows sh on sh.id = s.show_id
        where e.search @@ ${q} and ${scope(sql`s.show_id`, sql`e.session_id`)}`);
    if (want.has('transcript'))
      parts.push(sql`select 'transcript', t.id, t.session_id, s.show_id, s.title, ${sessionDate}, sh.name,
        coalesce(nullif(t.speaker,''),'Speaker'), ${hl(sql`t.text`)}, t.start_sec, t.end_sec, ts_rank(t.search, ${q}), null::text
        from transcript_turns t join sessions s on s.id = t.session_id join shows sh on sh.id = s.show_id
        where t.search @@ ${q} and ${scope(sql`s.show_id`, sql`t.session_id`)}`);
    if (want.has('topic'))
      parts.push(sql`select 'topic', p.id, p.session_id, s.show_id, s.title, ${sessionDate}, sh.name,
        p.title, ${hl(sql`p.title || ' — ' || p.summary`)}, p.start_sec, case when p.duration_sec > 0 then p.start_sec + p.duration_sec end, ts_rank(p.search, ${q}), null::text
        from topics p join sessions s on s.id = p.session_id join shows sh on sh.id = s.show_id
        where p.search @@ ${q} and ${scope(sql`s.show_id`, sql`p.session_id`)}`);
    if (want.has('wiki'))
      // A compact result lists a recap's session in `sessions`, so it needs its title.
      parts.push(sql`select 'wiki', w.id, w.session_id, w.show_id,
        ${compact ? sql`(select title from sessions where id = w.session_id)` : sql`null`}, null, sh.name,
        w.title, ${hl(sql`w.body_md`)}, null::float, null::float, ts_rank(w.search, ${q}), null::text
        from wiki_pages w join shows sh on sh.id = w.show_id
        where w.deleted_at is null and w.search @@ ${q} and ${scope(sql`w.show_id`, sql`w.session_id`)}`);
    if (want.has('wiki') && !sessionId)
      parts.push(sql`select 'wiki', w.id, null, null, null, null, t.name,
        w.title, ${hl(sql`w.body_md`)}, null::float, null::float, ts_rank(w.search, ${q}), w.team_id
        from wiki_pages w join teams t on t.id = w.team_id
        where w.show_id is null and w.deleted_at is null and w.search @@ ${q}
          and ${memberTeamCondition(ctx, sql`w.team_id`)}
          ${showId ? sql`and w.team_id = (select team_id from shows where id = ${showId})` : sql``}
          ${teamId ? sql`and w.team_id = ${teamId}` : sql``}`);
    if (want.has('session'))
      parts.push(sql`select 'session', s.id, s.id, s.show_id, s.title, ${sessionDate}, sh.name,
        s.title, ${hl(sql`s.title || ' ' || s.notes`)}, null::float, null::float, ts_rank(s.search, ${q}), null::text
        from sessions s join shows sh on sh.id = s.show_id
        where s.search @@ ${q} and ${scope(sql`s.show_id`, sql`s.id`)}`);
    if (want.has('comment'))
      parts.push(sql`select 'comment', c.comment_id, c.session_id, s.show_id, s.title, ${sessionDate}, sh.name,
        case when c.by_uploader then 'Comment by the uploader' else 'YouTube comment' end || ' (' || c.like_count || case when c.like_count = 1 then ' like)' else ' likes)' end,
        ${hl(sql`c.text`)},
        (select min(a.start_sec) from youtube_comment_anchors a where a.comment_row_id = c.id),
        null::float, ts_rank(c.search, ${q}), null::text
        from youtube_comments c join sessions s on s.id = c.session_id join shows sh on sh.id = s.show_id
        where c.search @@ ${q} and ${scope(sql`s.show_id`, sql`c.session_id`)}`);
    if (parts.length === 0) return compact ? { hits: [], sessions: {}, nextOffset: null } : [];

    const union = sql.join(parts, sql` union all `);
    // Reciprocal rank fusion: each kind is ranked on its own (ts_rank is not comparable across
    // kinds: a short event and a long wiki page score on different scales), then a hit scores
    // 1 / (RRF_K + its position in its kind): the kinds' lists are interleaved, best of each first,
    // with KIND_ORDER breaking ties between hits at the same position.
    const kindOrder = sql.raw(
      `case kind ${KIND_ORDER.map((k, i) => `when '${k}' then ${i}`).join(' ')} else ${KIND_ORDER.length} end`,
    );
    const rows = await ctx.db.execute<HitRow & { rank: number }>(
      // Name the columns here: a union takes its names from its first part, which varies with `kinds`.
      // Ties are common, so kind, id and session break them: pages taken with offset never overlap.
      sql`select ranked.*, 1.0::float / (${RRF_K} + kind_pos) as rank from (
          select hits.*, row_number() over (partition by kind
            order by text_rank desc, id, session_id) as kind_pos
          from (${union}) hits(kind, id, session_id, show_id, session_title, session_date,
            show_name, title, snippet, at_sec, end_sec, text_rank, team_id)) ranked
        order by kind_pos, ${kindOrder}, id, session_id
        limit ${limit + 1} offset ${offset}`,
    );
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    if (compact) return compactHits(page, offset, more);
    return page.map((r) => ({
      kind: r.kind,
      id: r.id,
      sessionId: r.session_id,
      showId: r.show_id,
      ...(r.team_id ? { teamId: r.team_id } : {}),
      sessionTitle: r.session_title,
      sessionDate: r.session_date,
      showName: r.show_name,
      title: r.title,
      snippet: r.snippet,
      atSec: r.at_sec,
      endSec: r.end_sec,
      rank: Number(r.rank),
    }));
  },
});

type HitRow = {
  kind: SearchHit['kind'];
  id: string;
  session_id: string | null;
  show_id: string | null;
  team_id: string | null;
  session_title: string | null;
  session_date: string | null;
  show_name: string;
  title: string;
  snippet: string;
  at_sec: number | null;
  end_sec: number | null;
};

/**
 * The compact search result: lean hits, each session once. Hits stop where hits and session
 * entries together would pass COMPACT_MAX_CHARS of JSON (always at least one).
 */
function compactHits(rows: HitRow[], offset: number, more: boolean): CompactSearch {
  const hits: CompactSearchHit[] = [];
  const sessions: CompactSearch['sessions'] = {};
  let size = 0;
  for (const r of rows) {
    const hit: CompactSearchHit = {
      kind: r.kind,
      id: r.id,
      ...(r.session_id ? { sessionId: r.session_id } : {}),
      ...(r.at_sec !== null ? { atSec: r.at_sec } : {}),
      ...(r.end_sec !== null ? { endSec: r.end_sec } : {}),
      ...(r.kind === 'wiki'
        ? r.team_id
          ? { teamId: r.team_id, teamName: r.show_name }
          : { showId: r.show_id! }
        : {}),
      title: r.title,
      snippet: r.snippet,
    };
    const session =
      r.session_id && r.session_title !== null && !sessions[r.session_id]
        ? { title: r.session_title, date: r.session_date, show: r.show_name }
        : undefined;
    size +=
      JSON.stringify(hit).length +
      1 +
      (session ? JSON.stringify({ [r.session_id!]: session }).length : 0);
    if (size > COMPACT_MAX_CHARS && hits.length > 0) break;
    hits.push(hit);
    if (session) sessions[r.session_id!] = session;
  }
  return {
    hits,
    sessions,
    nextOffset: hits.length < rows.length || more ? offset + hits.length : null,
  };
}

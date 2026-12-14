// YouTube comments of a session's video, stored by the worker's youtube_comments job
// (media.importComments). Read-only source data for agents: clippable moments (timestamped
// comments, hotspots) and running bits (references that recur across a show).

import type { CommentHotspot, CommentSessionCount, YoutubeComment } from '@autologger/contract';
import { type Ctx, defineOp } from '@nrvo/kernel-pg';
import {
  HOTSPOT_COMMENT_WEIGHT,
  HOTSPOT_MAX_STAMPS,
  HOTSPOT_WINDOW_SEC,
  hotspots,
} from '@nrvo/media';
import { type SQL, sql } from 'drizzle-orm';
import { requireSession, requireShow } from '../core/authz.ts';

/** Comment text is cut here unless fullText: true (one comment can be 10,000 characters). */
const TEXT_CUT = 1000;
/** Timestamps a hotspot call reads at most (most-liked comments first), whatever the show size. */
const MAX_HOTSPOT_STAMPS = 50_000;
/** covered: true counts citations overlapping a hotspot from this long before it starts… */
const COVER_BEFORE_SEC = 10;
/** …to this long after its last timestamp (a timestamp marks where the moment begins). */
const COVER_AFTER_SEC = 30;

/**
 * Hotspots of the comments matching `where` (alias c for youtube_comments, s for sessions),
 * from their anchors passing `anchorFilter` (alias a): texts cut in SQL and the read capped, so
 * a big show costs a bounded amount of memory. Also used by moments.highlights.
 */
export async function readHotspots(ctx: Ctx, where: SQL, anchorFilter: SQL) {
  const rows = await ctx.db.execute<{
    session_id: string;
    session_title: string;
    episode: string;
    episode_date: string | null;
    comment_id: string;
    text: string;
    like_count: number;
    start_sec: number;
    end_sec: number | null;
    stamps: number;
    source: 'timestamp' | 'meaning';
  }>(sql`select c.session_id, s.title as session_title, s.episode,
      s.episode_date::text as episode_date, c.comment_id, left(c.text, 300) as text,
      c.like_count, a.start_sec, a.end_sec, n.stamps, a.source
    from youtube_comments c
    join sessions s on s.id = c.session_id
    cross join lateral (select count(*)::int as stamps from youtube_comment_anchors x
      where x.comment_row_id = c.id) n
    join youtube_comment_anchors a on a.comment_row_id = c.id ${anchorFilter}
    where ${where} and n.stamps <= ${HOTSPOT_MAX_STAMPS}
    order by c.like_count desc, c.id
    limit ${MAX_HOTSPOT_STAMPS}`);
  const all = hotspots(
    rows.map((r) => ({
      sessionId: r.session_id,
      commentId: r.comment_id,
      text: r.text,
      likeCount: r.like_count,
      startSec: r.start_sec,
      endSec: r.end_sec,
      stamps: r.stamps,
      ...(r.source === 'meaning' ? { byMeaning: true } : {}),
    })),
  );
  return { rows, all };
}

defineOp({
  name: 'comments.list',
  description: `YouTube comments of a session's video (sessionId) or of every session of a show (showId), fetched by media_importComments (empty until then; check jobs_list kinds ["youtube_comments"]). Use them as audience signal to find clippable moments and running bits; they are not transcript text, so confirm a moment against transcript_text before citing it. Each comment: id (YouTube's; unique within a session), sessionId (and sessionTitle, episode and episodeDate with showId), parentId (null for top-level; replies follow YouTube's top replies, at most 5 per thread), text (cut at ${TEXT_CUT} characters with truncated: true; fullText: true for all of it), likes, pinned, hearted (by the channel), byUploader (and uploaderName, the only commenter name stored), postedAt (approximate), reaction (enjoyed, complaint or other, once media_embed has classified it: every comment with a timestamp and the top-level comments it indexes; a hotspot counts complaints too, moments_highlights does not) and anchors: the video timestamps written in the text as [{startSec, endSec}] in session seconds (video time is session time; endSec is set for a written range like "12:34-13:10"). Filters: query (full-text, websearch syntax, e.g. "fish segment" or "\\"bring back\\""), timestamped (only comments with anchors), minLikes, fromChannel (pinned, hearted or by the uploader), reaction (only that reaction, e.g. "complaint" to see what viewers disliked), replies: false (top-level only), fromSec/toSec (only comments with an anchor in [fromSec, toSec)). Order: with sessionId YouTube's top order; with showId most likes first. groupBy "hotspot" returns {total, hotspots} instead of comments: moments many comments point at, from the anchors of the matching comments — each hotspot starts at a timestamp and takes every timestamp up to ${HOTSPOT_WINDOW_SEC} s later, with startSec/endSec (session seconds), comments (distinct comments), likes, score and top (up to 3 most-liked comments {id, text, likes, atSec}), best score first; per session, also with showId (then with sessionTitle, episode, episodeDate). Each comment adds its likes + ${HOTSPOT_COMMENT_WEIGHT} to the score, split evenly between its timestamps (a comment naming two moments counts half for each; likes is that split sum). Comments with more than ${HOTSPOT_MAX_STAMPS} timestamps are timestamp lists (chapter outlines), not votes, and are left out of hotspots (they are still listed without groupBy); a call reads at most the ${MAX_HOTSPOT_STAMPS} timestamps of the most-liked matching comments. With groupBy "hotspot", covered: true adds to each hotspot citations (how many wiki citations of the show wiki and the team wiki overlap it, from ${COVER_BEFORE_SEC} s before its start to ${COVER_AFTER_SEC} s after its end) and coveredBy (up to 3: those whose range holds the hotspot's start first, then those starting closest to it: {pageId, title, startSec, endSec}; a page citing one range twice counts once) — citations: 0 means the wiki has nothing at a moment the audience points at, so one call checks audience coverage for a show. groupBy "session" returns {total, sessions} instead: per session with matching comments {sessionId, sessionTitle, episode, episodeDate, comments, likes}, most comments first — one call tells how many episodes a name or phrase comes up in (total is the number of sessions). For running bits, count the sessions a name or phrase comes up in with query and groupBy "session" (or search with kinds ["comment"]). limit defaults to 100 (max 1000); total is the number of matching comments (or hotspots), so page with offset. A query of only common words (e.g. "what it is") matches nothing in full-text search: the result then carries a note saying so (it does not mean no viewer wrote it).`,
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(
    ctx,
    {
      sessionId,
      showId,
      query,
      timestamped,
      minLikes,
      fromChannel,
      reaction,
      replies,
      fromSec,
      toSec,
      groupBy,
      meaning,
      covered,
      fullText,
      limit,
      offset,
    },
  ) {
    if (sessionId) await requireSession(ctx, sessionId, 'read');
    else await requireShow(ctx, showId!, 'read');
    // A query of stop words only ("what it is") can match nothing: say so rather than "0 comments".
    if (query) {
      const [{ nodes } = { nodes: 1 }] = await ctx.db.execute<{ nodes: number }>(
        sql`select numnode(websearch_to_tsquery('english', ${query}))::int as nodes`,
      );
      if (Number(nodes) === 0) {
        const note = `"${query}" has only common words (stop words such as "what", "it", "is") that full-text search ignores, so it matches nothing — this is not a sign that no viewer wrote it. Add a distinctive word.`;
        if (groupBy === 'hotspot') return { total: 0, hotspots: [], note };
        if (groupBy === 'session') return { total: 0, sessions: [], note };
        return { total: 0, comments: [], note };
      }
    }

    const anchorRange = (a: string): SQL => {
      const t = sql.raw(a);
      return sql`${meaning ? sql`` : sql`and ${t}.source = 'timestamp'`}
        ${fromSec !== undefined ? sql`and ${t}.start_sec >= ${fromSec}` : sql``}
        ${toSec !== undefined ? sql`and ${t}.start_sec < ${toSec}` : sql``}`;
    };
    const ranged = fromSec !== undefined || toSec !== undefined;
    const where = sql.join(
      [
        sessionId ? sql`c.session_id = ${sessionId}` : sql`s.show_id = ${showId!}`,
        query ? sql`c.search @@ websearch_to_tsquery('english', ${query})` : null,
        minLikes !== undefined ? sql`c.like_count >= ${minLikes}` : null,
        fromChannel ? sql`(c.pinned or c.hearted or c.by_uploader)` : null,
        reaction ? sql`c.reaction = ${reaction}` : null,
        replies ? null : sql`c.parent_id is null`,
        timestamped
          ? sql`exists (select 1 from youtube_comment_anchors a
              where a.comment_row_id = c.id and a.source = 'timestamp' ${anchorRange('a')})`
          : ranged
            ? sql`exists (select 1 from youtube_comment_anchors a
              where a.comment_row_id = c.id ${anchorRange('a')})`
            : null,
      ].filter((x): x is SQL => x !== null),
      sql` and `,
    );
    type SessionCols = { session_title: string; episode: string; episode_date: string | null };
    const sessionOf = (r: SessionCols) =>
      showId
        ? { sessionTitle: r.session_title, episode: r.episode, episodeDate: r.episode_date }
        : {};
    const sessionCols = sql`s.title as session_title, s.episode, s.episode_date::text as episode_date`;

    if (groupBy === 'session') {
      const rows = await ctx.db.execute<
        SessionCols & { session_id: string; comments: number; likes: number; total: number }
      >(sql`select c.session_id, ${sessionCols}, count(*)::int as comments,
          coalesce(sum(c.like_count), 0)::int as likes, count(*) over ()::int as total
        from youtube_comments c
        join sessions s on s.id = c.session_id
        where ${where}
        group by c.session_id, s.title, s.episode, s.episode_date
        order by comments desc, likes desc, c.session_id
        limit ${limit} offset ${offset}`);
      const sessions: CommentSessionCount[] = rows.map((r) => ({
        sessionId: r.session_id,
        sessionTitle: r.session_title,
        episode: r.episode,
        episodeDate: r.episode_date,
        comments: r.comments,
        likes: r.likes,
      }));
      let total = rows[0]?.total;
      if (total === undefined) {
        const [r] = await ctx.db.execute<{
          n: number;
        }>(sql`select count(distinct c.session_id)::int as n
          from youtube_comments c join sessions s on s.id = c.session_id where ${where}`);
        total = r?.n ?? 0;
      }
      return { total, sessions };
    }

    if (groupBy === 'hotspot') {
      const { rows, all } = await readHotspots(ctx, where, anchorRange('a'));
      const meta = new Map(rows.map((r) => [r.session_id, sessionOf(r as SessionCols)]));
      const list: CommentHotspot[] = all
        .slice(offset, offset + limit)
        .map((h) => ({ ...h, ...meta.get(h.sessionId) }));
      if (covered && list.length) {
        // Citations of the session's show wiki and its team wiki overlapping each hotspot (a
        // timestamp marks where a moment starts, so the window runs a little past it).
        const rows = await ctx.db.execute<{
          i: number;
          page_id: string;
          title: string;
          start_sec: number;
          end_sec: number | null;
          n: number;
          rn: number;
        }>(sql`select * from (
            select d.*, count(*) over (partition by d.i)::int as n,
              row_number() over (partition by d.i
                -- Citations that hold the hotspot's start first, then the closest start.
                order by (d.start_sec <= d.hs and coalesce(d.end_sec, d.start_sec) >= d.hs) desc,
                  abs(d.start_sec - d.hs), d.start_sec, d.page_id)::int as rn
            from (
              -- A page citing the same range twice (its story and its index line) counts once.
              select distinct h.i, h.s + ${COVER_BEFORE_SEC} as hs, p.id as page_id, p.title,
                wc.start_sec, wc.end_sec
              from jsonb_to_recordset(${JSON.stringify(
                list.map((h, i) => ({
                  i,
                  sid: h.sessionId,
                  s: h.startSec - COVER_BEFORE_SEC,
                  e: h.endSec + COVER_AFTER_SEC,
                })),
              )}::jsonb) as h(i int, sid text, s float8, e float8)
              join sessions se on se.id = h.sid
              join shows sh on sh.id = se.show_id
              join wiki_citations wc on wc.session_id = h.sid and wc.start_sec <= h.e
                and coalesce(wc.end_sec, wc.start_sec) >= h.s
              join wiki_pages p on p.id = wc.from_page_id and p.deleted_at is null
                and (p.show_id = sh.id or (p.show_id is null and p.team_id = sh.team_id))
            ) d
          ) x where rn <= 3 order by i, rn`);
        for (const h of list) {
          h.citations = 0;
          h.coveredBy = [];
        }
        for (const r of rows) {
          const h = list[Number(r.i)]!;
          h.citations = Number(r.n);
          h.coveredBy!.push({
            pageId: r.page_id,
            title: r.title,
            startSec: r.start_sec,
            endSec: r.end_sec,
          });
        }
      }
      return { total: all.length, hotspots: list };
    }

    const order = sessionId ? sql`c.ordinal` : sql`c.like_count desc, c.session_id, c.ordinal`;
    const rows = await ctx.db.execute<
      SessionCols & {
        id: string;
        session_id: string;
        comment_id: string;
        parent_id: string | null;
        text: string;
        like_count: number;
        pinned: boolean;
        hearted: boolean;
        by_uploader: boolean;
        uploader_name: string | null;
        posted_at: string | null;
        reaction: YoutubeComment['reaction'] | null;
        total: number;
        anchors: { startSec: number; endSec: number | null }[];
      }
    >(sql`select c.id, c.session_id, ${sessionCols}, c.comment_id, c.parent_id, c.text,
        c.like_count, c.pinned, c.hearted, c.by_uploader, c.uploader_name, c.posted_at,
        c.reaction, count(*) over ()::int as total,
        coalesce((select json_agg(case when a.source = 'meaning'
              then json_build_object('startSec', a.start_sec, 'endSec', a.end_sec,
                'source', a.source, 'score', round(a.score::numeric, 3))
              else json_build_object('startSec', a.start_sec, 'endSec', a.end_sec) end
            order by a.start_sec)
          from youtube_comment_anchors a where a.comment_row_id = c.id
            ${meaning ? sql`` : sql`and a.source = 'timestamp'`}), '[]'::json) as anchors
      from youtube_comments c
      join sessions s on s.id = c.session_id
      where ${where}
      order by ${order}
      limit ${limit} offset ${offset}`);
    let total = rows[0]?.total;
    if (total === undefined) {
      // Past the last page: count without the window.
      const [r] = await ctx.db.execute<{ n: number }>(sql`select count(*)::int as n
        from youtube_comments c join sessions s on s.id = c.session_id where ${where}`);
      total = r?.n ?? 0;
    }
    const comments: YoutubeComment[] = rows.map((r) => ({
      id: r.comment_id,
      sessionId: r.session_id,
      ...sessionOf(r),
      parentId: r.parent_id,
      text: fullText || r.text.length <= TEXT_CUT ? r.text : r.text.slice(0, TEXT_CUT),
      ...(!fullText && r.text.length > TEXT_CUT ? { truncated: true } : {}),
      likes: r.like_count,
      pinned: r.pinned,
      hearted: r.hearted,
      byUploader: r.by_uploader,
      uploaderName: r.uploader_name,
      postedAt: r.posted_at ? new Date(r.posted_at).toISOString() : null,
      ...(r.reaction ? { reaction: r.reaction } : {}),
      anchors: r.anchors,
    }));
    return { total, comments };
  },
});

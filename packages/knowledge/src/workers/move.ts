// wiki.move on Workers: a page moves between a space's wiki and its team's shared wiki, from the
// object that holds it to the destination's. A page id names its object, so the moved page gets a
// new id there (the one catalog difference from Postgres); [[links]] reach it by name and keep
// resolving.
//
// wiki.move runs in the page's object. `prepare` asks the destination (wiki.moveCheck) whether
// the title or an alias is taken and which of the body's links it cannot resolve. `run` soft-
// deletes the page (change entity `wiki_move`, whose `after` holds the destination and the new
// id) and sends wiki.moveIn through the outbox; the destination inserts the page under the new id
// with its revisions and one new revision (`wiki_move_in`). Undo is the source's: reverting
// `wiki_move` restores the page and sends wiki.moveUndo, which removes the copy unless it was
// edited since. Reverting `wiki_move_in` is a conflict naming the source.

import {
  badRequest,
  type ChangeEntityDef,
  type Ctx,
  conflict,
  defineOp,
  notFound,
  snapshot,
} from '@nrvo/kernel';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { normTitle, type WikiPage, type WikiSavedCitations } from '../contract/index.ts';
import { knowledgeWorkerConfig, knowledgeWorkerHost, opDescription } from './config.ts';
import { pageReview, savedCitations } from './review.ts';
import { type PageRow, wikiPages as pages, wikiRevisions as revisions } from './schema.ts';
import { pageMessage } from './view.ts';
import {
  findByTitle,
  indexWikiLinks,
  type Layer,
  layerHome,
  layerRef,
  linkNormsOf,
  loadPage,
  newPageId,
  nextRevision,
  pageHome,
  prepareTeamView,
  sameLayer,
  summaries,
  teamSide,
  unresolvedTargets,
} from './wiki.ts';

/** Send the team index the current state of space page `page` (changes.ts syncToTeam's twin). */
async function syncToTeam(ctx: Ctx, page: { id: string; showId: string | null }): Promise<void> {
  if (!page.showId) return;
  await knowledgeWorkerHost().sendToTeam(ctx, await pageMessage(ctx.db, page.showId, page.id));
}

/**
 * The UTF-8 bytes of body and revisions a move carries at most: an outbox payload is one SQLite
 * value (2 MB at most, in bytes; CJK text is 3 bytes a character).
 */
const MOVE_BYTES = 1_500_000;
const utf8 = new TextEncoder();
const bytesOf = (v: unknown) => utf8.encode(JSON.stringify(v)).length;

/** What the destination answers wiki.moveCheck. */
export interface MoveCheck {
  teamId: string;
  clash: { id: string; title: string } | null;
  unresolvedLinks: string[];
}

interface MovedRevision {
  revision: number;
  title: string;
  kind: string;
  bodyMd: string;
  aliases: string[];
  authorId: string | null;
  via: string;
  at: string;
}

/** What wiki.moveIn takes: the page as the destination will hold it. */
export interface MoveIn {
  showId?: string;
  teamId?: string;
  newId: string;
  page: {
    title: string;
    kind: string;
    bodyMd: string;
    aliases: string[];
    revision: number;
    createdBy?: string | null;
    createdAt?: string;
  };
  revisions: MovedRevision[];
  fromLabel: string;
  /** The page's id in its source; a move from the team wiki is undone at its destination. */
  sourceId?: string;
  fromTeam?: boolean;
  moverId: string;
  moverVia?: string;
}

/** What a source's `wiki_move` entry holds beside the page (its `after`). */
interface MovedTo {
  movedTo: { showId: string | null; teamId: string };
  newId: string;
  newRevision: number;
  fromLabel: string;
}

const WORKERS_MOVE_DESCRIPTION = (text: string) =>
  text.replace(
    'keeping its id, body, aliases and revision history',
    'keeping its body, aliases and revision history; the moved page gets a new pageId, returned in the result',
  );

const scopeOf = (l: Layer) => (l.showId ? { showId: l.showId } : { teamId: l.teamId });

/** The wiki a page leaves, as the destination's change log names it. */
async function wikiLabel(ctx: Pick<Ctx, 'db'>, layer: Layer): Promise<string> {
  if (!layer.showId) return 'the team wiki';
  const space = await knowledgeWorkerHost().space(ctx, layer.showId);
  const { labels } = knowledgeWorkerConfig();
  return `the ${labels.space} “${space?.name ?? layer.showId}”`;
}

export function registerMoveOps(): void {
  defineOp({
    name: 'wiki.move',
    description: WORKERS_MOVE_DESCRIPTION(opDescription('wiki.move')),
    kind: 'write',
    surfaces: ['web', 'mcp'],
    home: ({ pageId }) => pageHome(pageId),
    async prepare(actor, { pageId, showId, teamId }) {
      const host = knowledgeWorkerHost();
      const c = host.objectCtx(actor);
      const { row, layer: from } = await loadPage(c, pageId, 'write');
      if (teamId && teamId !== from.teamId) throw badRequest('Pages move only within their team.');
      const to: Layer = showId
        ? { showId, teamId: from.teamId }
        : { showId: null, teamId: from.teamId };
      if (sameLayer(from, to)) throw badRequest('The page is already in that wiki.');
      if (row.sessionId || row.kind === 'session')
        throw badRequest('A page tied to a session (a recap) stays in its show.');
      if (row.kind === 'hub' && !to.showId)
        throw badRequest("A hub is a show's main page and stays in a show wiki.");
      const check = (await host.wikiSystem(layerRef(to), 'wiki.moveCheck', {
        ...scopeOf(to),
        title: row.title,
        aliases: row.aliases,
        bodyMd: row.bodyMd,
      })) as MoveCheck;
      // A space of another team is not one this caller reaches from here.
      if (check.teamId !== from.teamId) throw notFound('Space');
      if (check.clash)
        throw conflict(
          `${to.showId ? 'That show' : 'The team wiki'} already has a page titled “${check.clash.title}” (pageId ${check.clash.id}). Nothing was moved.`,
        );
      return {
        to,
        newId: newPageId(to),
        unresolvedLinks: check.unresolvedLinks,
        fromLabel: await wikiLabel(c, from),
      };
    },
    async run(ctx, { pageId, compact }, prepared) {
      const { to, newId, unresolvedLinks, fromLabel } = prepared;
      const { row } = await loadPage(ctx, pageId, 'write');
      const newRevision = await nextRevision(ctx.db, row);
      const now = new Date();
      const [gone] = (await ctx.db
        .update(pages)
        .set({ deletedAt: now })
        .where(eq(pages.id, row.id))
        .returning()) as [PageRow];
      const movedTo: MovedTo = { movedTo: to, newId, newRevision, fromLabel };
      await ctx.record({
        entity: 'wiki_move',
        entityId: row.id,
        kind: 'delete',
        summary: to.showId
          ? `Moved wiki page “${row.title}” from the team wiki to a show`
          : `Moved wiki page “${row.title}” to the team wiki`,
        showId: row.showId,
        teamId: row.teamId,
        before: snapshot(row),
        after: { ...(snapshot(gone) as object), ...movedTo },
      });
      await syncToTeam(ctx, row);
      // Newest revisions first, as many as fit one message; older ones stay with the source.
      const history: MovedRevision[] = [];
      let bytes = bytesOf(row.bodyMd) + bytesOf(row.aliases) + bytesOf(row.title);
      for (const r of await ctx.db
        .select()
        .from(revisions)
        .where(eq(revisions.pageId, row.id))
        .orderBy(desc(revisions.revision))) {
        const one = { ...r, at: r.at.toISOString() } as unknown as MovedRevision;
        bytes += bytesOf(one);
        if (bytes > MOVE_BYTES) break;
        history.push(one);
      }
      const message: MoveIn = {
        ...scopeOf(to),
        newId,
        page: {
          title: row.title,
          kind: row.kind,
          bodyMd: row.bodyMd,
          aliases: row.aliases,
          revision: newRevision,
          createdBy: row.createdBy,
          createdAt: row.createdAt.toISOString(),
        },
        revisions: history,
        fromLabel,
        sourceId: row.id,
        fromTeam: !row.showId,
        moverId: ctx.actor.user.id,
        moverVia: ctx.actor.via,
      };
      await knowledgeWorkerHost().sendWiki(ctx, layerRef(to), 'wiki.moveIn', message);
      // The page as the destination will hold it.
      const moved: PageRow = {
        ...row,
        id: newId,
        showId: to.showId,
        teamId: to.showId ? null : to.teamId,
        revision: newRevision,
        updatedBy: ctx.actor.user.id,
        updatedAt: now,
        deletedAt: null,
      };
      const cited = {
        ...(await savedCitations(ctx, to, moved.bodyMd, null, [])),
        ...(await pageReview(ctx, to, moved, new Map())),
      };
      if (compact)
        return {
          id: moved.id,
          title: moved.title,
          kind: moved.kind,
          revision: moved.revision,
          unresolvedLinks,
          ...cited,
        } as never;
      const [summary] = await summaries(ctx.db, [moved]);
      const page: WikiPage = { ...summary!, bodyMd: moved.bodyMd, backlinks: [], backlinkCount: 0 };
      return { ...page, ...cited } as WikiPage & WikiSavedCitations;
    },
  });

  defineOp({
    name: 'wiki.moveCheck',
    description:
      'Whether a page moving into this wiki would clash (its title or an alias taken here) and which of its [[links]] would not resolve here (wiki.move’s `prepare`).',
    kind: 'read',
    surfaces: ['internal'],
    home: (input) => layerHome(input),
    async prepare(actor, input) {
      const c = knowledgeWorkerHost().objectCtx(actor);
      const layer = await systemLayer(c, input);
      return prepareTeamView(c, layer, { names: linkNormsOf(input.bodyMd) });
    },
    async run(ctx, input, view): Promise<MoveCheck> {
      const layer = await systemLayer(ctx, input);
      let clash: PageRow | undefined;
      for (const name of [input.title, ...input.aliases]) {
        clash = await findByTitle(ctx.db, layer, name);
        if (clash) break;
      }
      const self = new Set([input.title, ...input.aliases].map(normTitle));
      const unresolvedLinks = (
        await unresolvedTargets(ctx.db, layer, input.bodyMd, teamSide(view))
      ).filter((t) => !self.has(normTitle(t)));
      return {
        teamId: layer.teamId,
        clash: clash ? { id: clash.id, title: clash.title } : null,
        unresolvedLinks,
      };
    },
  });

  defineOp({
    name: 'wiki.moveIn',
    description:
      'Insert a page moved here from another wiki of the team, under its new id (the source’s outbox). Idempotent by newId.',
    kind: 'write',
    surfaces: ['internal'],
    home: (input) => layerHome(input),
    async run(ctx, input) {
      const m = input as unknown as MoveIn;
      const layer = await systemLayer(ctx, m);
      const [exists] = await ctx.db
        .select({ id: pages.id })
        .from(pages)
        .where(eq(pages.id, m.newId));
      if (exists) return { created: false };
      // Taken since wiki.move checked: the page keeps its body under a marked title, and drops
      // the aliases another page holds here.
      let title = m.page.title;
      for (let n = 1; await findByTitle(ctx.db, layer, title); n++)
        title = `${m.page.title} (moved${n > 1 ? ` ${n}` : ''})`;
      const aliases: string[] = [];
      for (const a of m.page.aliases)
        if (normTitle(a) !== normTitle(title) && !(await findByTitle(ctx.db, layer, a)))
          aliases.push(a);
      const now = new Date();
      const [row] = (await ctx.db
        .insert(pages)
        .values({
          id: m.newId,
          showId: layer.showId,
          teamId: layer.showId ? null : layer.teamId,
          kind: m.page.kind,
          title,
          titleNorm: normTitle(title),
          bodyMd: m.page.bodyMd,
          aliases,
          sessionId: null,
          revision: m.page.revision,
          createdBy: m.page.createdBy ?? m.moverId,
          createdAt: m.page.createdAt ? new Date(m.page.createdAt) : now,
          updatedBy: m.moverId,
          updatedAt: now,
        })
        .returning()) as [PageRow];
      const old = m.revisions
        .filter((r) => r.revision < row.revision)
        .map((r) => ({ ...r, pageId: row.id, at: new Date(r.at) }));
      for (const r of old) await ctx.db.insert(revisions).values(r as never);
      await ctx.db.insert(revisions).values({
        pageId: row.id,
        revision: row.revision,
        title: row.title,
        kind: row.kind,
        bodyMd: row.bodyMd,
        aliases: row.aliases,
        authorId: m.moverId,
        via: (m.moverVia ?? 'system') as never,
      });
      await ctx.record({
        entity: 'wiki_move_in',
        entityId: row.id,
        kind: 'create',
        summary: `Moved wiki page “${row.title}” here from ${m.fromLabel}`,
        showId: row.showId,
        teamId: row.teamId,
        after: {
          ...(snapshot(row) as object),
          fromLabel: m.fromLabel,
          sourceId: m.sourceId ?? null,
          fromTeam: m.fromTeam ?? false,
        },
      });
      await indexWikiLinks(ctx.db, row.id, row.bodyMd, null);
      await syncToTeam(ctx, row);
      return { created: true };
    },
  });

  defineOp({
    name: 'wiki.moveBack',
    description:
      'Bring back a team page whose move into a space was undone in that space (the space’s outbox). Idempotent.',
    kind: 'write',
    surfaces: ['internal'],
    home: (input) => layerHome(input),
    async run(ctx, input) {
      const { pageId, toLabel } = input;
      const layer = await systemLayer(ctx, input);
      const [row] = await ctx.db.select().from(pages).where(eq(pages.id, pageId));
      if (!row?.deletedAt) return { restored: false };
      // Taken since the move: the page comes back under a marked title.
      let title = row.title;
      for (let n = 1; await findByTitle(ctx.db, layer, title); n++)
        title = `${row.title} (moved back${n > 1 ? ` ${n}` : ''})`;
      const [back] = (await ctx.db
        .update(pages)
        .set({ deletedAt: null, title, titleNorm: normTitle(title) })
        .where(eq(pages.id, row.id))
        .returning()) as [PageRow];
      await ctx.record({
        entity: 'wiki_move',
        entityId: row.id,
        kind: 'create',
        summary: `Moved wiki page “${back.title}” back from ${toLabel}`,
        showId: back.showId,
        teamId: back.teamId,
        after: snapshot(back),
      });
      await indexWikiLinks(ctx.db, back.id, back.bodyMd, null);
      return { restored: true };
    },
  });

  defineOp({
    name: 'wiki.moveUndo',
    description:
      'Remove the copy of a moved page whose move was undone at its source (the source’s outbox). The copy stays when it was edited since the move.',
    kind: 'write',
    surfaces: ['internal'],
    home: (input) => layerHome(input),
    async run(ctx, input) {
      const { newId, revision, fromLabel } = input;
      const [row] = await ctx.db
        .select()
        .from(pages)
        .where(and(eq(pages.id, newId), isNull(pages.deletedAt)));
      if (!row || row.revision !== revision) return { removed: false };
      const [gone] = (await ctx.db
        .update(pages)
        .set({ deletedAt: new Date() })
        .where(eq(pages.id, row.id))
        .returning()) as [PageRow];
      await ctx.record({
        entity: 'wiki_move_in',
        entityId: row.id,
        kind: 'delete',
        summary: `Moved wiki page “${row.title}” back to ${fromLabel}`,
        showId: row.showId,
        teamId: row.teamId,
        before: snapshot(row),
        after: { ...(snapshot(gone) as object), fromLabel },
      });
      await syncToTeam(ctx, row);
      return { removed: true };
    },
  });
}

/** The layer an internal op names, in this object (the system has no access to check). */
async function systemLayer(
  ctx: Pick<Ctx, 'db'>,
  input: { showId?: string | null; teamId?: string | null },
): Promise<Layer> {
  const teamId = await knowledgeWorkerHost().teamOf(ctx);
  if (input.showId) {
    if (!(await knowledgeWorkerHost().space(ctx, input.showId))) throw notFound('Space');
    return { showId: input.showId, teamId };
  }
  return { showId: null, teamId };
}

/** The destination a source's `wiki_move` entry sent the page to. */
const movedToOf = (after: unknown) => after as MovedTo;

/**
 * The source's move: undo restores the page (the generic soft-delete undo, then re-indexing) and
 * asks the destination to remove its copy. A redo would move nothing: it is refused.
 */
const wikiMove: ChangeEntityDef = {
  table: pages,
  softDelete: true,
  reindex: (db, row) => indexWikiLinks(db, row.id as string, row.bodyMd as string, null),
  async beforeRevert(_ctx, c) {
    if (c.revertOf) throw conflict('To move the page again, use wiki_move.');
  },
  async afterRevert(ctx, c) {
    if (c.showId) await syncToTeam(ctx, { id: c.entityId, showId: c.showId });
    const { movedTo, newId, newRevision, fromLabel } = movedToOf(c.after);
    await knowledgeWorkerHost().sendWiki(ctx, layerRef(movedTo), 'wiki.moveUndo', {
      ...scopeOf(movedTo),
      newId,
      revision: newRevision,
      fromLabel,
    });
  },
};

interface MovedIn {
  fromLabel?: string;
  sourceId?: string | null;
  fromTeam?: boolean;
  revision?: number;
}

/**
 * The destination's side of a move. A move from a space is undone from that space's change log;
 * a move from the team wiki (whose change log no op lists) is undone here: the copy goes, unless
 * edited or moved on since, and the team object brings its page back (wiki.moveBack).
 */
const wikiMoveIn: ChangeEntityDef = {
  table: pages,
  softDelete: true,
  async beforeRevert(ctx, c) {
    const info = (c.after ?? c.before) as MovedIn | null;
    if (c.revertOf) throw conflict('To move the page again, use wiki_move.');
    if (c.kind !== 'create' || !info?.fromTeam || !info.sourceId)
      throw conflict(
        `Undo this move from the change log of ${info?.fromLabel ?? 'the wiki it came from'}.`,
      );
    const [row] = await ctx.db.select().from(pages).where(eq(pages.id, c.entityId));
    if (!row || row.deletedAt)
      throw conflict('The page is no longer in this wiki; this move can no longer be undone.');
    if (row.revision !== info.revision)
      throw conflict(
        'The page was edited since it moved here; move it back with wiki_move instead (nothing was changed).',
      );
  },
  async afterRevert(ctx, c) {
    const info = c.after as MovedIn;
    if (c.showId) await syncToTeam(ctx, { id: c.entityId, showId: c.showId });
    const teamId = c.teamId ?? (await knowledgeWorkerHost().teamOf(ctx));
    const here: Layer = { showId: c.showId, teamId };
    await knowledgeWorkerHost().sendWiki(ctx, layerRef({ showId: null, teamId }), 'wiki.moveBack', {
      teamId,
      pageId: info.sourceId,
      toLabel: await wikiLabel(ctx, here),
    });
  },
};

export const moveChangeEntities = { wiki_move: wikiMove, wiki_move_in: wikiMoveIn };

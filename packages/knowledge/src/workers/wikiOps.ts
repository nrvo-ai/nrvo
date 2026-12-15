// The wiki.* ops on Workers: the Postgres module's ops (../ops/wiki.ts), same names, inputs,
// outputs, checks and errors, run in the object that holds the wiki (a space's or the team's).
// What an op needs of the team comes from a TeamView its `prepare` fetched; a space write sends
// the team index the page's new state through the outbox. Registered by
// registerKnowledgeWorkerOps() after configureKnowledgeWorkers (descriptions are the variant's).

import {
  type Actor,
  badRequest,
  type Ctx,
  conflict,
  defineOp,
  notFound,
  type ScopeCtx,
  snapshot,
} from '@nrvo/kernel';
import { and, desc, eq, ne } from 'drizzle-orm';
import { normTitle } from '../contract/index.ts';
import { MAX_ALIASES, occurrences, relabelCitations, replaceOutsideLinks } from '../wikiText.ts';
import { syncToTeam } from './changes.ts';
import { knowledgeWorkerConfig, knowledgeWorkerHost, opDescription } from './config.ts';
import {
  clampCitationEnds,
  pageReview,
  refuseBadCitations,
  savedCitations,
  storedRefHint,
} from './review.ts';
import { type PageRow, wikiPages as pages, wikiRevisions as revisions } from './schema.ts';
import type { TeamView } from './view.ts';
import {
  addRevision,
  checkShortCitations,
  findByTitle,
  fullPage,
  indexWikiLinks,
  type Layer,
  layerHome,
  layerRef,
  linkNormsOf,
  live,
  loadPage,
  lockAtRevision,
  newPageId,
  nextRevision,
  noteWriter,
  pageHome,
  prepareTeamView,
  requireLayer,
  summaries,
  teamSide,
  unresolvedTargets,
  userRefs,
  wikiNames,
} from './wiki.ts';

/** The source label as a heading word ("Recording"). */
const sourceLabel = () => {
  const s = knowledgeWorkerConfig().labels.source;
  return s.charAt(0).toUpperCase() + s.slice(1);
};

/**
 * Refuse aliases a page is given that another live page of its wiki already carries as a title or
 * alias: a [[link]] can reach only one page per name, so the second would silently lose it.
 * Aliases the page already had are left alone (an older clash is wiki.lint's nameClashes).
 */
async function refuseAliasClashes(
  ctx: Ctx,
  layer: Layer,
  page: { id: string; title: string; aliases: string[] } | null,
  aliases: string[],
): Promise<void> {
  const had = new Set([page?.title ?? '', ...(page?.aliases ?? [])].map(normTitle));
  const added = aliases.filter((a) => !had.has(normTitle(a)));
  if (!added.length) return;
  const own = await ctx.db
    .select({ id: pages.id, title: pages.title, aliases: pages.aliases })
    .from(pages)
    .where(
      and(
        live,
        layer.showId ? eq(pages.showId, layer.showId) : eq(pages.teamId, layer.teamId),
        page ? ne(pages.id, page.id) : undefined,
      ),
    );
  const taken = new Map<string, { id: string; title: string }>();
  for (const r of own)
    for (const n of [r.title, ...r.aliases]) taken.set(normTitle(n), { id: r.id, title: r.title });
  const clashes = added.flatMap((a) => {
    const other = taken.get(normTitle(a));
    return other ? [`“${a}” (on “${other.title}”, pageId ${other.id})`] : [];
  });
  if (clashes.length)
    throw conflict(
      `Another page of this wiki already has the name ${clashes.join(', ')}: a [[link]] reaches only one page per name. Nothing was saved. If it is the same person or thing, merge the pages with wiki_merge; if not, give this page a more specific alias (e.g. with a qualifier in parentheses).`,
    );
}

/** A page id of another wiki than `layer`'s: the Postgres op's message for it. */
function refuseOtherWiki(pageId: string, layer: Layer): void {
  const home = pageHome(pageId);
  const here = layerRef(layer);
  if (home.kind === here.kind && home.id === here.id) return;
  throw badRequest(
    home.kind === knowledgeWorkerConfig().scopes.space
      ? 'That page belongs to another show (move it with wiki_move).'
      : 'That page is in the team wiki: pass teamId (or move it with wiki_move).',
  );
}

/** What a save answers: the page (or its compact form) with its citations and review items. */
async function saved(
  ctx: Ctx,
  layer: Layer,
  row: PageRow,
  view: TeamView | undefined,
  compact: boolean | undefined,
  extra: object,
  full: 'page' | 'summary' = 'page',
) {
  const side = teamSide(view);
  const byName = await wikiNames(ctx.db, layer, side);
  const review = await pageReview(ctx, layer, row, byName);
  if (compact)
    return {
      id: row.id,
      title: row.title,
      kind: row.kind,
      revision: row.revision,
      unresolvedLinks: await unresolvedTargets(ctx.db, layer, row.bodyMd, side),
      ...extra,
      ...review,
    };
  if (full === 'summary') return { ...(await summaries(ctx.db, [row]))[0]!, ...extra, ...review };
  return { ...(await fullPage(ctx.db, row, layer, { view })), ...extra, ...review };
}

/** The ScopeCtx an op's `prepare` checks access with (the object's own database). */
const prepCtx = (actor: Actor): ScopeCtx => knowledgeWorkerHost().objectCtx(actor);

export function registerWikiOps(): void {
  defineOp({
    name: 'wiki.list',
    description: opDescription('wiki.list'),
    kind: 'read',
    surfaces: ['web', 'mcp'],
    home: (input) => layerHome(input),
    async run(ctx, input) {
      await requireLayer(ctx, input, 'read');
      return { pages: [], total: 0, nextOffset: null };
    },
  });

  defineOp({
    name: 'wiki.createUpload',
    description: opDescription('wiki.createUpload'),
    kind: 'write',
    surfaces: ['mcp'],
    home: (input) => layerHome(input),
    async run(ctx, { showId, teamId }) {
      await requireLayer(ctx, { showId, teamId }, 'write');
      throw knowledgeWorkerHost().uploadsUnavailable();
    },
  });

  defineOp({
    name: 'wiki.upsert',
    description: opDescription('wiki.upsert'),
    kind: 'write',
    surfaces: ['web', 'mcp'],
    home: (input) => layerHome(input),
    async prepare(actor, input) {
      const c = prepCtx(actor);
      const layer = await requireLayer(c, input, 'write');
      return prepareTeamView(c, layer, {
        names: linkNormsOf(input.bodyMd ?? ''),
        title: input.title,
      });
    },
    async run(ctx, input, view) {
      const layer = await requireLayer(ctx, input, 'write');
      if (!layer.showId && (input.kind === 'session' || input.sessionId))
        throw badRequest(
          'Team wiki pages are not tied to a session: session recaps (kind "session", sessionId) belong in the show wiki (showId).',
        );
      if (input.bodyUploadId) throw knowledgeWorkerHost().uploadsUnavailable();
      const bodyMd = input.bodyMd ?? '';
      if (input.kind === 'session' && !input.sessionId)
        throw badRequest('Session pages need a sessionId.');
      if (input.pageId) refuseOtherWiki(input.pageId, layer);
      if (input.kind === 'hub') {
        if (!layer.showId)
          throw badRequest("A hub is a show's main page: create it in the show wiki (showId).");
        // The page this save updates (by pageId, else by title or alias as below) may be the hub.
        const self = input.pageId ?? (await findByTitle(ctx.db, layer, input.title))?.id;
        const [other] = await ctx.db
          .select({ id: pages.id, title: pages.title })
          .from(pages)
          .where(
            and(
              live,
              eq(pages.showId, layer.showId),
              eq(pages.kind, 'hub'),
              self ? ne(pages.id, self) : undefined,
            ),
          )
          .limit(1);
        if (other)
          throw conflict(
            `This show already has a hub, “${other.title}” (pageId ${other.id}); update it instead.`,
          );
      }
      if (input.sessionId) {
        const host = knowledgeWorkerHost();
        if (!host.requireSource) throw notFound(sourceLabel());
        const source = await host.requireSource(ctx, input.sessionId, 'read');
        if (source.showId !== layer.showId)
          throw badRequest('That session belongs to another show.');
      }
      const found = input.pageId
        ? (await loadPage(ctx, input.pageId, 'write')).row
        : await findByTitle(ctx.db, layer, input.title);
      if (found && input.create)
        throw conflict(
          `create: a page ${found.titleNorm === normTitle(input.title) ? 'titled' : 'with the alias'} “${input.title}” already exists in this wiki: “${found.title}” (pageId ${found.id}, revision ${found.revision}). Nothing was saved. To change it, read it and save with pageId and baseRevision (or use wiki_patch); to make a separate page, pick another title.`,
        );
      if (!found && input.baseRevision !== undefined)
        throw conflict(
          `No page titled “${input.title}” exists any more (renamed or deleted since revision ${input.baseRevision}). Nothing was saved; find it with wiki_list, or leave out baseRevision to create a new page.`,
        );
      const existing = found && (await lockAtRevision(ctx, found, input.baseRevision));
      const clash = await findByTitle(ctx.db, layer, input.title);
      if (clash && clash.id !== existing?.id)
        throw conflict(`A page titled “${clash.title}” already exists.`);
      if (input.aliases) await refuseAliasClashes(ctx, layer, existing ?? null, input.aliases);
      if (layer.showId && normTitle(input.title) !== existing?.titleNorm) {
        const team = view.teamPage;
        if (team)
          throw conflict(
            `The team wiki has a page titled “${team.title}” (pageId ${team.id}), which [[${team.title}]] on this show's pages already links. Edit that page (wiki_upsert with teamId), or give this page another title.`,
          );
      }
      // One live recap per session (#429).
      if (input.kind === 'session' && input.sessionId && existing?.sessionId !== input.sessionId) {
        const [recap] = await ctx.db
          .select({ id: pages.id, title: pages.title })
          .from(pages)
          .where(
            and(
              live,
              eq(pages.kind, 'session'),
              eq(pages.sessionId, input.sessionId),
              existing ? ne(pages.id, existing.id) : undefined,
            ),
          )
          .limit(1);
        if (recap)
          throw conflict(
            `Session ${input.sessionId} already has a recap, “${recap.title}” (pageId ${recap.id}). Update that page (wiki_upsert with its pageId — pass a new title there to rename it — or wiki_patch) instead of creating a second one. Nothing was saved.`,
          );
      }
      // Matched by title/alias (no pageId): keep the canonical title; renaming needs an explicit pageId.
      const title = existing && !input.pageId ? existing.title : input.title;
      const sessionId = input.sessionId ?? existing?.sessionId ?? null;
      const clamp = await clampCitationEnds(ctx, layer, bodyMd, sessionId);
      const relabel = relabelCitations(clamp.bodyMd, sessionId);
      const values = {
        kind: input.kind,
        title,
        titleNorm: normTitle(title),
        bodyMd: relabel.bodyMd,
        aliases: input.aliases ?? existing?.aliases ?? [],
        sessionId,
        updatedBy: ctx.actor.user.id,
        updatedAt: new Date(),
      };
      checkShortCitations(values.bodyMd, values.sessionId);
      await noteWriter(ctx.db, ctx.actor);
      let row: PageRow;
      if (existing) {
        [row] = (await ctx.db
          .update(pages)
          .set({ ...values, revision: await nextRevision(ctx.db, existing) })
          .where(eq(pages.id, existing.id))
          .returning()) as [PageRow];
        await ctx.record({
          entity: 'wiki_page',
          entityId: row.id,
          kind: 'update',
          summary: `Edited wiki page “${row.title}”`,
          showId: row.showId,
          teamId: row.teamId,
          sessionId: row.sessionId,
          before: snapshot(existing),
          after: snapshot(row),
        });
      } else {
        [row] = (await ctx.db
          .insert(pages)
          .values({
            id: newPageId(layer),
            showId: layer.showId,
            teamId: layer.showId ? null : layer.teamId,
            ...values,
            createdBy: ctx.actor.user.id,
          })
          .returning()) as [PageRow];
        await ctx.record({
          entity: 'wiki_page',
          entityId: row.id,
          kind: 'create',
          summary: `Created wiki page “${row.title}”`,
          showId: row.showId,
          teamId: row.teamId,
          sessionId: row.sessionId,
          after: snapshot(row),
        });
      }
      await addRevision(ctx, row);
      await indexWikiLinks(ctx.db, row.id, row.bodyMd, row.sessionId);
      await syncToTeam(ctx, row);
      const cited = await savedCitations(
        ctx,
        layer,
        row.bodyMd,
        row.sessionId,
        clamp.clamped,
        relabel.relabeled,
        clamp.episodeRefs,
      );
      if (input.strictCitations) await refuseBadCitations(ctx, row, cited);
      return (await saved(ctx, layer, row, view, input.compact, cited)) as never;
    },
  });

  defineOp({
    name: 'wiki.patch',
    description: opDescription('wiki.patch'),
    kind: 'write',
    surfaces: ['web', 'mcp'],
    home: ({ pageId }) => pageHome(pageId),
    async prepare(actor, input) {
      const c = prepCtx(actor);
      const { row, layer } = await loadPage(c, input.pageId, 'write');
      return prepareTeamView(c, layer, {
        names: linkNormsOf(row.bodyMd, input.append ?? '', ...input.edits.map((e) => e.replace)),
      });
    },
    async run(
      ctx,
      { pageId, edits, append, appendUploadId, aliases, baseRevision, strictCitations, compact },
      view,
    ) {
      const loaded = await loadPage(ctx, pageId, 'write');
      const row = await lockAtRevision(ctx, loaded.row, baseRevision);
      const layer = loaded.layer;
      if (!edits.length && !append && !appendUploadId && aliases === undefined)
        throw badRequest('Give at least one edit, append, appendUploadId or aliases.');
      if (aliases) await refuseAliasClashes(ctx, layer, row, aliases);
      if (appendUploadId) throw knowledgeWorkerHost().uploadsUnavailable();
      let body = row.bodyMd;
      for (const [i, e] of edits.entries()) {
        if (e.all) {
          const r = replaceOutsideLinks(body, e.find, e.replace);
          if (r.replaced === 0)
            throw badRequest(
              r.skipped
                ? `edits[${i}].find occurs only inside [[links]] or citation labels (${r.skipped} times), which all: true leaves alone; target one with a find that includes its brackets.`
                : `edits[${i}].find was not found in the page (it must match exactly, including case and whitespace).${await storedRefHint(ctx, layer.teamId, e.find)}`,
            );
          body = r.body;
          continue;
        }
        const n = occurrences(body, e.find);
        if (n !== 1)
          throw badRequest(
            n === 0
              ? `edits[${i}].find was not found in the page (it must match exactly, including case and whitespace).${await storedRefHint(ctx, layer.teamId, e.find)}`
              : `edits[${i}].find matches ${n} times; include more surrounding text so it matches once, or pass all: true to replace every one.`,
          );
        const i0 = body.indexOf(e.find);
        body = body.slice(0, i0) + e.replace + body.slice(i0 + e.find.length);
      }
      if (append) body = body && !body.endsWith('\n') ? `${body}\n${append}` : body + append;
      const clamp = await clampCitationEnds(ctx, layer, body, row.sessionId);
      const relabel = relabelCitations(clamp.bodyMd, row.sessionId);
      body = relabel.bodyMd;
      if (body.length > 100_000) throw badRequest('The page would exceed 100000 characters.');
      checkShortCitations(body, row.sessionId);
      await noteWriter(ctx.db, ctx.actor);
      const [after] = (await ctx.db
        .update(pages)
        .set({
          bodyMd: body,
          ...(aliases !== undefined ? { aliases } : {}),
          revision: await nextRevision(ctx.db, row),
          updatedBy: ctx.actor.user.id,
          updatedAt: new Date(),
        })
        .where(eq(pages.id, row.id))
        .returning()) as [PageRow];
      await ctx.record({
        entity: 'wiki_page',
        entityId: row.id,
        kind: 'update',
        summary: `Edited wiki page “${row.title}”`,
        showId: row.showId,
        teamId: row.teamId,
        sessionId: row.sessionId,
        before: snapshot(row),
        after: snapshot(after),
      });
      await addRevision(ctx, after);
      await indexWikiLinks(ctx.db, after.id, after.bodyMd, after.sessionId);
      await syncToTeam(ctx, after);
      const cited = await savedCitations(
        ctx,
        layer,
        after.bodyMd,
        after.sessionId,
        clamp.clamped,
        relabel.relabeled,
        clamp.episodeRefs,
      );
      if (strictCitations) await refuseBadCitations(ctx, after, cited);
      return (await saved(ctx, layer, after, view, compact, cited, 'summary')) as never;
    },
  });

  defineOp({
    name: 'wiki.delete',
    description: opDescription('wiki.delete'),
    kind: 'write',
    surfaces: ['web', 'mcp'],
    home: ({ pageId }) => pageHome(pageId),
    async run(ctx, { pageId }) {
      const { row } = await loadPage(ctx, pageId, 'write');
      const [after] = await ctx.db
        .update(pages)
        .set({ deletedAt: new Date() })
        .where(eq(pages.id, pageId))
        .returning();
      await ctx.record({
        entity: 'wiki_page',
        entityId: row.id,
        kind: 'delete',
        summary: `Deleted wiki page “${row.title}”`,
        showId: row.showId,
        teamId: row.teamId,
        sessionId: row.sessionId,
        before: snapshot(row),
        after: snapshot(after),
      });
      await syncToTeam(ctx, row);
      return { deleted: true as const };
    },
  });

  defineOp({
    name: 'wiki.revisions',
    description: opDescription('wiki.revisions'),
    kind: 'read',
    surfaces: ['web', 'mcp'],
    home: ({ pageId }) => pageHome(pageId),
    async run(ctx, { pageId }) {
      await loadPage(ctx, pageId, 'read');
      const rows = await ctx.db
        .select()
        .from(revisions)
        .where(eq(revisions.pageId, pageId))
        .orderBy(desc(revisions.revision));
      const users = await userRefs(
        ctx.db,
        rows.map((r) => r.authorId),
      );
      return rows.map((r) => ({
        revision: r.revision,
        title: r.title,
        bodyMd: r.bodyMd,
        author: r.authorId ? (users.get(r.authorId) ?? null) : null,
        via: r.via,
        at: r.at.toISOString(),
      }));
    },
  });

  defineOp({
    name: 'wiki.restore',
    description: opDescription('wiki.restore'),
    kind: 'write',
    surfaces: ['web'],
    home: ({ pageId }) => pageHome(pageId),
    async run(ctx, { pageId, revision }) {
      const { row, layer } = await loadPage(ctx, pageId, 'write');
      const [rev] = await ctx.db
        .select()
        .from(revisions)
        .where(and(eq(revisions.pageId, pageId), eq(revisions.revision, revision)));
      if (!rev) throw notFound('Revision');
      await noteWriter(ctx.db, ctx.actor);
      const [after] = (await ctx.db
        .update(pages)
        .set({
          title: rev.title,
          titleNorm: normTitle(rev.title),
          bodyMd: rev.bodyMd,
          aliases: rev.aliases,
          revision: await nextRevision(ctx.db, row),
          updatedBy: ctx.actor.user.id,
          updatedAt: new Date(),
        })
        .where(eq(pages.id, pageId))
        .returning()) as [PageRow];
      await addRevision(ctx, after);
      await indexWikiLinks(ctx.db, after.id, after.bodyMd, after.sessionId);
      await ctx.record({
        entity: 'wiki_page',
        entityId: pageId,
        kind: 'update',
        summary: `Restored “${after.title}” to revision ${revision}`,
        showId: row.showId,
        teamId: row.teamId,
        sessionId: row.sessionId,
        before: snapshot(row),
        after: snapshot(after),
      });
      await syncToTeam(ctx, after);
      return fullPage(ctx.db, after, layer);
    },
  });

  defineOp({
    name: 'wiki.merge',
    description: opDescription('wiki.merge'),
    kind: 'write',
    surfaces: ['web', 'mcp'],
    home: ({ pageId }) => pageHome(pageId),
    async prepare(actor, input) {
      const c = prepCtx(actor);
      const { layer } = await loadPage(c, input.pageId, 'write');
      return prepareTeamView(c, layer, { names: linkNormsOf(input.bodyMd) });
    },
    async run(ctx, { pageId, mergePageId, bodyMd, baseRevision, compact }, view) {
      if (pageId === mergePageId) throw badRequest('pageId and mergePageId are the same page.');
      const kept = await loadPage(ctx, pageId, 'write');
      const layer = kept.layer;
      const mergeHome = pageHome(mergePageId);
      const here = layerRef(layer);
      if (mergeHome.kind !== here.kind || mergeHome.id !== here.id)
        throw badRequest(
          'The pages are in different wikis: move one with wiki_move first, then merge.',
        );
      const gone = (await loadPage(ctx, mergePageId, 'write')).row;
      const keep = await lockAtRevision(ctx, kept.row, baseRevision);
      if (gone.kind === 'hub') throw badRequest("A hub can't be merged away: merge into it.");
      if (gone.sessionId && gone.sessionId !== keep.sessionId)
        throw badRequest(
          `“${gone.title}” is the recap of another session; a recap stays with its session.`,
        );
      const names = [gone.title, ...gone.aliases];
      const had = new Set([keep.title, ...keep.aliases].map(normTitle));
      const aliasesAdded = names.filter(
        (n, i) =>
          !had.has(normTitle(n)) && names.findIndex((m) => normTitle(m) === normTitle(n)) === i,
      );
      if (keep.aliases.length + aliasesAdded.length > MAX_ALIASES)
        throw badRequest(
          `The kept page would have ${keep.aliases.length + aliasesAdded.length} aliases (at most ${MAX_ALIASES}): remove some with wiki_patch { pageId, aliases } first. Nothing was merged.`,
        );
      const [goneAfter] = (await ctx.db
        .update(pages)
        .set({ deletedAt: new Date() })
        .where(eq(pages.id, gone.id))
        .returning()) as [PageRow];
      // The duplicate's names must not clash with a third page (checked once it is deleted).
      await refuseAliasClashes(ctx, layer, keep, [...keep.aliases, ...aliasesAdded]);
      await ctx.record({
        entity: 'wiki_page',
        entityId: gone.id,
        kind: 'delete',
        summary: `Merged wiki page “${gone.title}” into “${keep.title}”`,
        showId: gone.showId,
        teamId: gone.teamId,
        sessionId: gone.sessionId,
        before: snapshot(gone),
        after: snapshot(goneAfter),
      });
      await syncToTeam(ctx, gone);
      const clamp = await clampCitationEnds(ctx, layer, bodyMd, keep.sessionId);
      const relabel = relabelCitations(clamp.bodyMd, keep.sessionId);
      checkShortCitations(relabel.bodyMd, keep.sessionId);
      await noteWriter(ctx.db, ctx.actor);
      const [after] = (await ctx.db
        .update(pages)
        .set({
          bodyMd: relabel.bodyMd,
          aliases: [...keep.aliases, ...aliasesAdded],
          revision: await nextRevision(ctx.db, keep),
          updatedBy: ctx.actor.user.id,
          updatedAt: new Date(),
        })
        .where(eq(pages.id, keep.id))
        .returning()) as [PageRow];
      await ctx.record({
        entity: 'wiki_page',
        entityId: keep.id,
        kind: 'update',
        summary: `Merged “${gone.title}” into wiki page “${keep.title}”`,
        showId: keep.showId,
        teamId: keep.teamId,
        sessionId: keep.sessionId,
        before: snapshot(keep),
        after: snapshot(after),
      });
      await addRevision(ctx, after);
      await indexWikiLinks(ctx.db, after.id, after.bodyMd, after.sessionId);
      await syncToTeam(ctx, after);
      const cited = await savedCitations(
        ctx,
        layer,
        after.bodyMd,
        after.sessionId,
        clamp.clamped,
        relabel.relabeled,
        clamp.episodeRefs,
      );
      const merged = { merged: { pageId: gone.id, title: gone.title }, aliasesAdded };
      return (await saved(ctx, layer, after, view, compact, { ...cited, ...merged })) as never;
    },
  });
}

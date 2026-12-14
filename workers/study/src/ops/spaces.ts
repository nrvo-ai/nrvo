// Study's ops on one space, run in its object: reading it, its settings (web-only), agents'
// source proposals, and spaces.init (internal: the space half of spaces.create). Every change the
// account's index must reflect leaves through the outbox. Descriptions are Postgres Study's.

import { enqueue } from '@nrvo/host';
import {
  badRequest,
  type Ctx,
  conflict,
  defineOp,
  pickFields,
  registerChangeEntity,
  snapshot,
  unavailable,
} from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { type SpaceRow, spaces } from '../schema/space.ts';
import { requireSpace } from '../scopes.ts';
import { recordOf, toSpace } from '../spaceRecord.ts';

/** What spaces.update changes: undo writes back just these. */
const SPACE_SETTINGS = [
  'name',
  'description',
  'topicMap',
  'exportPluginName',
  'exportRepo',
  'exportInstallationId',
  'exportLicense',
  'exportAuthor',
];
/** What spaces.proposeSource changes: undo writes back only the proposals. */
const SPACE_PROPOSALS = ['proposedSources'];
const pick = (row: object | undefined, fields: string[]) =>
  snapshot(pickFields(row as Record<string, unknown> | undefined, fields));

const spaceRef = (id: string) => ({ kind: 'space', id });

/** Tell the account's index what the space is now (after a change or its undo). */
async function reindex(ctx: Pick<Ctx, 'db'>, row: SpaceRow): Promise<void> {
  await enqueue(ctx.db, { kind: 'space.updated', payload: recordOf(row) });
}

async function reindexAfterUndo(ctx: Ctx, restored: Record<string, unknown> | undefined) {
  const id = restored?.id as string | undefined;
  if (!id) return;
  const [row] = await ctx.db.select().from(spaces).where(eq(spaces.id, id));
  if (row) await reindex(ctx, row);
}

/** A space is never deleted by undoing its creation (its index row and code would dangle). */
async function keepTheSpace(_ctx: Ctx, c: { kind: string }) {
  if (c.kind === 'create')
    throw conflict('A space’s creation cannot be undone; change its settings instead.');
}

// Two entities over the same row, so an agent's proposal and a person's settings are undone
// independently and neither undo ever rewrites the other's columns.
registerChangeEntity('space', {
  table: spaces,
  fields: SPACE_SETTINGS,
  fieldsMovedMessage:
    'The space’s settings changed again since; this change can no longer be undone.',
  beforeRevert: keepTheSpace,
  afterRevert: (ctx, _c, restored) => reindexAfterUndo(ctx, restored),
});
registerChangeEntity('space_proposals', {
  table: spaces,
  fields: SPACE_PROPOSALS,
  fieldsMovedMessage:
    'The space’s proposed sources changed again since; this change can no longer be undone.',
  afterRevert: (ctx, _c, restored) => reindexAfterUndo(ctx, restored),
});

defineOp({
  name: 'spaces.get',
  description:
    'One space (spaceId from spaces_list): name, code, description, its seed topic map (the hub pages agents start from) and export settings, with your access.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ spaceId }) => spaceRef(spaceId),
  async run(ctx, input) {
    const { space, access } = await requireSpace(ctx, input.spaceId, 'read');
    return toSpace(recordOf(space), access);
  },
});

defineOp({
  name: 'spaces.update',
  description:
    'Change a space’s name, description, seed topic map or export settings (plugin name, license as an SPDX id — MIT, Apache-2.0, BSD-3-Clause, ISC or CC-BY-4.0 — and author name for plugin.json and LICENSE, GitHub owner/repo and the Study GitHub App installation id). The repository and installation id are set together (a GitHub target) or both null (the local export repository on the server); a GitHub target is checked when saved: the server must have the GitHub App, the owner must be on its STUDY_EXPORT_OWNERS and the installation must belong to that owner. Managers only.',
  kind: 'write',
  surfaces: ['web'],
  home: ({ spaceId }) => spaceRef(spaceId),
  async run(ctx, input) {
    const { space } = await requireSpace(ctx, input.spaceId, 'manage');
    const { spaceId: _, ...patch } = input;
    const set = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (!Object.keys(set).length) return toSpace(recordOf(space), 'manage');
    if (input.exportRepo !== undefined || input.exportInstallationId !== undefined) {
      const repo = input.exportRepo === undefined ? space.exportRepo : input.exportRepo;
      const installationId =
        input.exportInstallationId === undefined
          ? space.exportInstallationId
          : input.exportInstallationId;
      if (!repo !== !installationId)
        throw badRequest(
          'Set the GitHub repository and the installation id together, or clear both to export to the local repository.',
        );
      // Exports are not on Workers yet (plan 2a-4): no GitHub App to check a target with.
      if (repo && installationId)
        throw unavailable(
          'This server has no GitHub App configured: exports can only go to the local repository.',
        );
    }
    const [row] = await ctx.db.update(spaces).set(set).where(eq(spaces.id, space.id)).returning();
    await ctx.record({
      entity: 'space',
      entityId: space.id,
      kind: 'update',
      summary: `Updated space ${row!.name}`,
      showId: space.id,
      teamId: space.teamId,
      before: pick(space, SPACE_SETTINGS),
      after: pick(row, SPACE_SETTINGS),
    });
    await reindex(ctx, row!);
    return toSpace(recordOf(row!), 'manage');
  },
});

defineOp({
  name: 'spaces.proposeSource',
  description:
    'Suggest a source for a space’s allowlist (a domain, an RSS/Atom feed, an arXiv API query or a changelog page) with the trust tier you think it deserves and why. It waits for a person to confirm it in the web app; nothing is fetched from it until then. Prefer primary sources (the vendor’s own docs and research), then reputable ones (peer-reviewed, standards bodies, major labs).',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ spaceId }) => spaceRef(spaceId),
  async run(ctx, input) {
    const { space, access } = await requireSpace(ctx, input.spaceId, 'write');
    const { spaceId: _, ...entry } = input;
    const value = entry.value.toLowerCase();
    if (space.proposedSources.some((p) => p.kind === entry.kind && p.value.toLowerCase() === value))
      return toSpace(recordOf(space), access);
    const proposed = [
      ...space.proposedSources,
      { ...entry, proposedBy: ctx.actor.clientName ?? ctx.actor.user.name },
    ];
    const [row] = await ctx.db
      .update(spaces)
      .set({ proposedSources: proposed })
      .where(eq(spaces.id, space.id))
      .returning();
    await ctx.record({
      entity: 'space_proposals',
      entityId: space.id,
      kind: 'update',
      summary: `Proposed source ${entry.value}`,
      showId: space.id,
      teamId: space.teamId,
      before: pick(space, SPACE_PROPOSALS),
      after: pick(row, SPACE_PROPOSALS),
    });
    await reindex(ctx, row!);
    return toSpace(recordOf(row!), access);
  },
});

defineOp({
  name: 'spaces.init',
  description:
    'Internal: create this space object’s space (the space half of spaces.create, after the account indexed it). Once: later calls return the space as it is.',
  kind: 'write',
  surfaces: ['internal'],
  home: ({ id }) => spaceRef(id),
  async run(ctx, input) {
    const [had] = await ctx.db.select().from(spaces).where(eq(spaces.id, input.id));
    if (had) return recordOf(had);
    const [row] = await ctx.db
      .insert(spaces)
      .values({ ...input, createdBy: ctx.actor.user.id })
      .returning();
    await ctx.record({
      entity: 'space',
      entityId: row!.id,
      kind: 'create',
      summary: `Created space ${row!.name}`,
      showId: row!.id,
      teamId: row!.teamId,
      before: null,
      after: snapshot(row),
    });
    await enqueue(ctx.db, { kind: 'space.indexed', payload: recordOf(row!) });
    return recordOf(row!);
  },
});

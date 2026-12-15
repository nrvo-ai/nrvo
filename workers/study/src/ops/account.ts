// Study's account ops: who you are, your teams, agent tokens, and the spaces you can open and
// create. They run in the account object (no `home`), which holds the host's identity tables, the
// personal teams and the index of spaces. Descriptions are Postgres Study's, verbatim.

import { type OpOutcome, registerTokenOps, teamMembers, teams } from '@nrvo/host';
import { badRequest, conflict, defineOp, newId, unavailable } from '@nrvo/kernel';
import type { Space, TeamSummary } from '@nrvo/study-server/contract';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { currentObject } from '../objects/current.ts';
import { spaceObject } from '../objects/stubs.ts';
import { personalTeams, spacesIndex } from '../schema/account.ts';
import type { SpaceRecord } from '../schema/space.ts';
import { accessOf, requireTeam } from '../scopes.ts';
import { codeFrom, toSpace } from '../spaceRecord.ts';

defineOp({
  name: 'me.get',
  description:
    'Who you are acting as: your user (id, email, name) and your personal team id (where spaces you create go by default).',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  allowPending: true,
  async run(ctx) {
    const [p] = await ctx.db
      .select({ teamId: personalTeams.teamId })
      .from(personalTeams)
      .where(eq(personalTeams.userId, ctx.actor.user.id));
    const u = ctx.actor.user;
    return {
      user: {
        id: u.id,
        email: u.email,
        name: u.name,
        isSuperadmin: u.isSuperadmin,
        status: u.status,
      },
      personalTeamId: p?.teamId ?? null,
    };
  },
});

defineOp({
  name: 'teams.list',
  description:
    'Your teams with your role (owner, admin, member). `personal` marks your own one-person team. Use a team id with spaces_list or spaces_create.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx): Promise<TeamSummary[]> {
    const rows = await ctx.db
      .select({
        id: teams.id,
        name: teams.name,
        role: teamMembers.role,
        personal: personalTeams.userId,
      })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .leftJoin(personalTeams, eq(personalTeams.teamId, teams.id))
      .where(eq(teamMembers.userId, ctx.actor.user.id))
      .orderBy(teams.createdAt);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      role: r.role,
      personal: r.personal !== null,
    }));
  },
});

defineOp({
  name: 'spaces.list',
  description:
    'The spaces you can open (a space is a research topic or a course with its own wiki, allowed sources and documents), with your access (read, write or manage). Optional teamId narrows to one team.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, input): Promise<Space[]> {
    const memberships = await ctx.db
      .select({ teamId: teamMembers.teamId, role: teamMembers.role })
      .from(teamMembers)
      .where(eq(teamMembers.userId, ctx.actor.user.id));
    const roles = new Map(memberships.map((m) => [m.teamId, m.role]));
    const teamIds = input.teamId ? [input.teamId].filter((t) => roles.has(t)) : [...roles.keys()];
    if (!teamIds.length) return [];
    const rows = await ctx.db
      .select()
      .from(spacesIndex)
      .where(and(inArray(spacesIndex.teamId, teamIds), eq(spacesIndex.initialized, true)))
      .orderBy(asc(spacesIndex.name));
    return rows.flatMap((s) =>
      s.space ? [toSpace(s.space, accessOf(roles.get(s.teamId) ?? null) ?? 'write')] : [],
    );
  },
});

/**
 * Index rows whose space object is being started right now (by id), per account object: a create
 * that races one of them conflicts instead of taking it over as a retry.
 */
const starting = new Set<string>();

defineOp({
  name: 'spaces.create',
  description:
    'Create a space (a research topic or a course) in a team you belong to (default: your personal team). `topicMap` lists the seed hub titles. Its allowlist starts empty: a human adds trusted sources in the web app.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, input): Promise<Space> {
    let teamId = input.teamId;
    if (!teamId) {
      const [p] = await ctx.db
        .select({ teamId: personalTeams.teamId })
        .from(personalTeams)
        .where(eq(personalTeams.userId, ctx.actor.user.id));
      if (!p) throw badRequest('You have no personal team; pass teamId (from teams_list).');
      teamId = p.teamId;
    }
    const role = await requireTeam(ctx, teamId, 'write');
    const code = input.code ?? codeFrom(input.name);
    const clash = `The team already has a space with code ${code}; pass another code.`;
    const [existing] = await ctx.db
      .select({ id: spacesIndex.id, initialized: spacesIndex.initialized })
      .from(spacesIndex)
      .where(and(eq(spacesIndex.teamId, teamId), eq(spacesIndex.code, code)));
    // An index row whose space never started (a failed create) is finished by this one.
    if (existing && (existing.initialized || starting.has(existing.id))) throw conflict(clash);
    const id = existing?.id ?? newId('spc');
    if (!existing)
      await ctx.db
        .insert(spacesIndex)
        .values({ id, teamId, name: input.name, code, kind: input.kind, initialized: false });
    starting.add(id);

    // After the index row commits: start the space's object (idempotent), then mark the row
    // initialized here before answering, so the code is held from then on whatever happens to
    // the space's own report (its outbox, which redelivers until it lands).
    const { env, faults, indexSpace } = currentObject();
    const space = { id, teamId, name: input.name, kind: input.kind, code };
    const out = {} as Space;
    ctx.afterCommit(
      async () => {
        try {
          if (faults?.failNextSpaceInit) {
            faults.failNextSpaceInit = false;
            throw new Error('test fault: the space object did not start');
          }
          const started = (await spaceObject(env, id).init(
            { ...space, description: input.description, topicMap: input.topicMap },
            ctx.actor,
            role,
          )) as unknown as OpOutcome;
          if (!started.ok) throw new Error(started.error.message);
          await indexSpace!(started.data as SpaceRecord);
          Object.assign(out, toSpace(started.data as SpaceRecord, accessOf(role)!));
        } catch (e) {
          console.warn(`spaces.create: starting space ${id} failed: ${(e as Error).message}`);
          throw unavailable('The space could not be started. Create it again to finish.');
        } finally {
          starting.delete(id);
        }
      },
      { required: true },
    );
    return out;
  },
});

registerTokenOps({
  list: 'Your personal access tokens (for connecting an agent). Secrets are never shown.',
  create:
    'Create a personal access token for an agent (Authorization: Bearer <token> on /mcp). The secret is shown once.',
  revoke: 'Revoke one of your personal access tokens (tokenId from tokens_list).',
});

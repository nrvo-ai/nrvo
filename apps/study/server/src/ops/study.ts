// Study's own ops: your account and teams, spaces, agent tokens, a space's change log and jobs.
// The documents and knowledge modules register the rest (ops/index.ts).

import { normalizeSourceValue } from '@nrvo/documents';
import { docSources } from '@nrvo/documents/schema';
import { mintPat } from '@nrvo/host-node';
import {
  apiTokens,
  badRequest,
  cancelsNewer,
  changes,
  conflict,
  defineOp,
  forbidden,
  jobs,
  newId,
  notFound,
  type OpWatch,
  pickFields,
  registerChangeEntity,
  revertChange,
  scopeTopic,
  snapshot,
  subscribe,
  teamMembers,
  teams,
  users,
} from '@nrvo/kernel-pg';
import { and, desc, eq, inArray, isNull, not, sql } from 'drizzle-orm';
import type { JobSummary, Space, TeamSummary } from '../contract.ts';
import { checkExportTarget } from '../github.ts';
import { personalTeams, spaces } from '../schema.ts';
import { requireSpace, requireTeam, type SpaceRow, teamRole } from '../scopes.ts';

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
/** What spaces.proposeSource / resolveProposal change: undo writes back only the proposals. */
const SPACE_PROPOSALS = ['proposedSources'];
const pick = (row: object | undefined, fields: string[]) =>
  snapshot(pickFields(row as Record<string, unknown> | undefined, fields));

// Two entities over the same row, so an agent's proposal and a person's settings are undone
// independently and neither undo ever rewrites the other's columns.
registerChangeEntity('space', {
  table: spaces,
  fields: SPACE_SETTINGS,
  fieldsMovedMessage:
    'The space’s settings changed again since; this change can no longer be undone.',
} as never);
registerChangeEntity('space_proposals', {
  table: spaces,
  fields: SPACE_PROPOSALS,
  fieldsMovedMessage:
    'The space’s proposed sources changed again since; this change can no longer be undone.',
} as never);

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function toSpace(s: SpaceRow, access: Space['access']): Space {
  return {
    id: s.id,
    teamId: s.teamId,
    name: s.name,
    kind: s.kind,
    code: s.code,
    description: s.description,
    topicMap: s.topicMap,
    proposedSources: s.proposedSources,
    exportPluginName: s.exportPluginName,
    exportRepo: s.exportRepo,
    exportInstallationId: s.exportInstallationId,
    exportLicense: s.exportLicense,
    exportAuthor: s.exportAuthor,
    access,
    createdAt: s.createdAt.toISOString(),
  };
}

/** A space code from its name: the capital letters of its words, else its first letters. */
export function codeFrom(name: string): string {
  const words = name.toUpperCase().match(/[A-Z0-9]+/g) ?? [];
  const initials = words.map((w) => w[0]).join('');
  const code = (initials.length >= 2 ? initials : words.join('')).replace(/^[^A-Z]+/, '');
  return (code || 'SPACE').slice(0, 12);
}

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
      .from(spaces)
      .where(inArray(spaces.teamId, teamIds))
      .orderBy(spaces.name);
    return rows.map((s) => {
      const role = roles.get(s.teamId);
      return toSpace(s, role === 'owner' || role === 'admin' ? 'manage' : 'write');
    });
  },
});

defineOp({
  name: 'spaces.get',
  description:
    'One space (spaceId from spaces_list): name, code, description, its seed topic map (the hub pages agents start from) and export settings, with your access.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, input) {
    const { space, access } = await requireSpace(ctx, input.spaceId, 'read');
    return toSpace(space, access);
  },
});

defineOp({
  name: 'spaces.create',
  description:
    'Create a space (a research topic or a course) in a team you belong to (default: your personal team). `topicMap` lists the seed hub titles. Its allowlist starts empty: a human adds trusted sources in the web app.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, input) {
    let teamId = input.teamId;
    if (!teamId) {
      const [p] = await ctx.db
        .select({ teamId: personalTeams.teamId })
        .from(personalTeams)
        .where(eq(personalTeams.userId, ctx.actor.user.id));
      if (!p) throw badRequest('You have no personal team; pass teamId (from teams_list).');
      teamId = p.teamId;
    }
    await requireTeam(ctx, teamId, 'write');
    const code = input.code ?? codeFrom(input.name);
    const [clash] = await ctx.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(and(eq(spaces.teamId, teamId), eq(spaces.code, code)));
    if (clash) throw conflict(`The team already has a space with code ${code}; pass another code.`);
    const [row] = await ctx.db
      .insert(spaces)
      .values({
        id: newId('spc'),
        teamId,
        name: input.name,
        kind: input.kind,
        code,
        description: input.description,
        topicMap: input.topicMap,
        createdBy: ctx.actor.user.id,
      })
      .returning();
    await ctx.record({
      entity: 'space',
      entityId: row!.id,
      kind: 'create',
      summary: `Created space ${row!.name}`,
      showId: row!.id,
      teamId,
      before: null,
      after: snapshot(row),
    });
    const role = await teamRole(ctx, teamId);
    return toSpace(row!, role === 'owner' || role === 'admin' ? 'manage' : 'write');
  },
});

defineOp({
  name: 'spaces.update',
  description:
    'Change a space’s name, description, seed topic map or export settings (plugin name, license as an SPDX id — MIT, Apache-2.0, BSD-3-Clause, ISC or CC-BY-4.0 — and author name for plugin.json and LICENSE, GitHub owner/repo and the Study GitHub App installation id). The repository and installation id are set together (a GitHub target) or both null (the local export repository on the server); a GitHub target is checked when saved: the server must have the GitHub App, the owner must be on its STUDY_EXPORT_OWNERS and the installation must belong to that owner. Managers only.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, input) {
    const { space } = await requireSpace(ctx, input.spaceId, 'manage');
    const { spaceId: _, ...patch } = input;
    const set = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (!Object.keys(set).length) return toSpace(space, 'manage');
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
      if (repo && installationId) await checkExportTarget(installationId, repo);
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
    return toSpace(row!, 'manage');
  },
});

defineOp({
  name: 'spaces.proposeSource',
  description:
    'Suggest a source for a space’s allowlist (a domain, an RSS/Atom feed, an arXiv API query or a changelog page) with the trust tier you think it deserves and why. It waits for a person to confirm it in the web app; nothing is fetched from it until then. Prefer primary sources (the vendor’s own docs and research), then reputable ones (peer-reviewed, standards bodies, major labs).',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, input) {
    const { space, access } = await requireSpace(ctx, input.spaceId, 'write');
    const { spaceId: _, ...entry } = input;
    const value = entry.value.toLowerCase();
    if (space.proposedSources.some((p) => p.kind === entry.kind && p.value.toLowerCase() === value))
      return toSpace(space, access);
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
    return toSpace(row!, access);
  },
});

defineOp({
  name: 'spaces.resolveProposal',
  description:
    'Accept (add to the allowlist) or dismiss one proposed source of a space, by its kind and value, in one step: the space row is locked, so a proposal an agent adds meanwhile is never lost. Managers only.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, input) {
    await requireSpace(ctx, input.spaceId, 'manage');
    const [space] = await ctx.db
      .select()
      .from(spaces)
      .where(eq(spaces.id, input.spaceId))
      .for('update');
    const key = (p: { kind: string; value: string }) => `${p.kind}:${p.value.toLowerCase()}`;
    const want = key(input);
    const proposal = space!.proposedSources.find((p) => key(p) === want);
    if (!proposal) throw notFound('Proposed source');
    if (input.accept) {
      const { proposedBy: _, ...entry } = proposal;
      const [dup] = await ctx.db
        .select({ id: docSources.id })
        .from(docSources)
        .where(
          and(
            eq(docSources.spaceId, space!.id),
            eq(docSources.kind, entry.kind),
            eq(docSources.value, entry.value),
          ),
        );
      if (!dup) {
        const [source] = await ctx.db
          .insert(docSources)
          .values({
            id: newId('dsr'),
            spaceId: space!.id,
            teamId: space!.teamId,
            kind: entry.kind,
            value: normalizeSourceValue(entry.kind, entry.value),
            trust: entry.trust,
            label: entry.label ?? null,
            notes: entry.notes ?? null,
            approvedBy: ctx.actor.user.id,
          })
          .returning();
        // Same change group as the proposal's removal: undoing this change removes the source.
        await ctx.record({
          entity: 'doc_source',
          entityId: source!.id,
          kind: 'create',
          summary: `Added source ${source!.value}`,
          showId: space!.id,
          teamId: space!.teamId,
          before: null,
          after: snapshot(source),
        });
      }
    }
    const [row] = await ctx.db
      .update(spaces)
      .set({ proposedSources: space!.proposedSources.filter((p) => key(p) !== want) })
      .where(eq(spaces.id, space!.id))
      .returning();
    await ctx.record({
      entity: 'space_proposals',
      entityId: space!.id,
      kind: 'update',
      summary: `${input.accept ? 'Allowlisted' : 'Dismissed'} proposed source ${proposal.value}`,
      showId: space!.id,
      teamId: space!.teamId,
      before: pick(space, SPACE_PROPOSALS),
      after: pick(row, SPACE_PROPOSALS),
    });
    return toSpace(row!, 'manage');
  },
});

defineOp({
  name: 'tokens.list',
  description: 'Your personal access tokens (for connecting an agent). Secrets are never shown.',
  kind: 'read',
  surfaces: ['web'],
  async run(ctx) {
    const rows = await ctx.db
      .select()
      .from(apiTokens)
      .where(
        and(
          eq(apiTokens.userId, ctx.actor.user.id),
          eq(apiTokens.kind, 'pat'),
          isNull(apiTokens.revokedAt),
        ),
      )
      .orderBy(apiTokens.createdAt);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.createdAt.toISOString(),
      lastUsedAt: iso(r.lastUsedAt),
    }));
  },
});

defineOp({
  name: 'tokens.create',
  description:
    'Create a personal access token for an agent (Authorization: Bearer <token> on /mcp). The secret is shown once.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, input) {
    const { token, row } = await mintPat(ctx.db, { userId: ctx.actor.user.id, name: input.name });
    return {
      token,
      tokenInfo: {
        id: row.id,
        name: row.name,
        createdAt: row.createdAt.toISOString(),
        lastUsedAt: null,
      },
    };
  },
});

defineOp({
  name: 'tokens.revoke',
  description: 'Revoke one of your personal access tokens (tokenId from tokens_list).',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, input) {
    const rows = await ctx.db
      .update(apiTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(apiTokens.id, input.tokenId),
          eq(apiTokens.userId, ctx.actor.user.id),
          isNull(apiTokens.revokedAt),
        ),
      )
      .returning({ id: apiTokens.id });
    if (!rows.length) throw notFound('Token');
    return { revoked: true };
  },
});

defineOp({
  name: 'changes.list',
  description:
    'Recent changes in a space (newest first): who made each (person or agent, and which agent client), what changed and whether it was undone. Undo one with changes_revert.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, input) {
    await requireSpace(ctx, input.spaceId, 'read');
    const rows = await ctx.db
      .select({ c: changes, actorName: users.name })
      .from(changes)
      .leftJoin(users, eq(users.id, changes.actorId))
      .where(eq(changes.showId, input.spaceId))
      .orderBy(desc(changes.at))
      .limit(input.limit);
    return rows.map(({ c, actorName }) => ({
      id: c.id,
      at: c.at.toISOString(),
      op: c.op,
      entity: c.entity,
      entityId: c.entityId,
      kind: c.kind,
      summary: c.summary,
      via: c.via,
      clientName: c.clientName,
      actorName,
      revertedAt: iso(c.revertedAt),
    }));
  },
});

defineOp({
  name: 'changes.revert',
  description:
    'Undo one change of a space (changeId from changes_list): restores what it changed. Only the latest change of an item can be undone (conflict otherwise). Agents can undo only changes agents made; what a person did (approvals, allowlist, document decisions, settings, exports) is forbidden here. The undo is itself a change.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, input) {
    const [c] = await ctx.db.select().from(changes).where(eq(changes.id, input.changeId));
    if (!c?.showId) throw notFound('Change');
    await requireSpace(ctx, c.showId, 'write');
    // Trust decisions are human: an agent may undo or redo only what agents did. Anything a
    // person did (approvals, the allowlist, document decisions, space settings, exports) is
    // undone in the web app.
    if (ctx.actor.via === 'mcp' && c.via !== 'mcp')
      throw forbidden('A person made this change; only a person can undo it (in the web app).');
    if (c.revertedAt) throw conflict('This change was already undone.');
    const [latest] = await ctx.db
      .select({ id: changes.id })
      .from(changes)
      .where(
        and(
          eq(changes.entity, c.entity),
          eq(changes.entityId, c.entityId),
          isNull(changes.revertedAt),
          // Compare in SQL: `c.at` as a JS Date has lost its microseconds.
          not(cancelsNewer(sql`(select at from kernel.changes where id = ${c.id})`)),
        ),
      )
      .orderBy(desc(changes.at))
      .limit(1);
    if (latest?.id !== c.id)
      throw conflict('This item changed again since; undo the newer change first.');
    return { changeId: await revertChange(ctx, c) };
  },
});

/**
 * jobs.list waitSec: subscribe to the space's topic before the op runs (so a change committed
 * meanwhile isn't missed); `wait` resolves when a listed queued/running job changes status (the
 * worker's claims and outcomes arrive through Postgres NOTIFY, see useJobAnnouncer in
 * kernel.ts), on timeout or abort. Nothing unfinished in the list: answer at once. Waiting holds
 * no database connection.
 */
function watchSpaceJobs(spaceId: string, ms: number, signal?: AbortSignal): OpWatch<JobSummary[]> {
  type Seen = { id?: string; status?: string };
  const seen: Seen[] = [];
  let onMessage = (m: Seen) => void seen.push(m);
  const unsubscribe = subscribe(scopeTopic('space', spaceId), (m) => {
    if (m.type === 'invalidate' && m.entity === 'job')
      onMessage({ id: m.id, status: m.job?.status });
  });
  let finish = () => {};
  const onAbort = () => finish();
  let timer: NodeJS.Timeout | undefined;
  const cancel = () => {
    unsubscribe();
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    finish();
  };
  return {
    cancel,
    wait(list) {
      const pending = new Map(
        list
          .filter((j) => j.status === 'queued' || j.status === 'running')
          .map((j) => [j.id, j.status]),
      );
      if (!pending.size || signal?.aborted) return null;
      // A progress update of a listed job doesn't count; a status change does.
      const relevant = (m: Seen) => !!m.id && pending.has(m.id) && m.status !== pending.get(m.id);
      return new Promise<void>((resolve) => {
        finish = () => {
          finish = () => {};
          resolve();
          cancel();
        };
        if (seen.some(relevant)) return finish();
        onMessage = (m) => {
          if (relevant(m)) finish();
        };
        timer = setTimeout(() => finish(), ms);
        timer.unref();
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

defineOp({
  name: 'jobs.list',
  description:
    'Background work of a space, newest first: document fetches and extraction (doc_fetch, doc_extract), feed polls, exports, YouTube downloads (youtube_import) and transcriptions (transcribe), with status (queued, running, done, failed), progress and error. ' +
    'documentId is set on doc_fetch/doc_extract jobs and recordingId on recording jobs; filter with documentId (one document\'s fetch and extraction) or recordingId (with kinds ["youtube_import","transcribe"] for a transcript). ' +
    'To wait, pass status ["queued","running"] and waitSec (1–55): while any listed job is unfinished the call holds until one of them changes status (starts, finishes, fails), then returns the fresh list — or returns after waitSec when nothing changed. Call it again until the list is empty (empty = nothing pending; a failed job\'s error says why — documents_refetch retries a document). No sleep loop is needed; without waitSec the call answers at once. ' +
    'Export jobs (kind knowledge_export) carry `release`: the version exported and, once done, the git branch, tag and commit sha pushed (null before); other kinds have release null.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  watch: ({ spaceId, waitSec }, signal) =>
    waitSec ? watchSpaceJobs(spaceId, waitSec * 1000, signal) : null,
  async run(ctx, input) {
    await requireSpace(ctx, input.spaceId, 'read');
    // Never the payload itself: an export's holds the whole plugin tree.
    const rows = await ctx.db
      .select({
        id: jobs.id,
        kind: jobs.kind,
        recordingId: jobs.sessionId,
        documentId: sql<string | null>`${jobs.payload}->>'documentId'`,
        status: jobs.status,
        progress: jobs.progress,
        error: jobs.error,
        createdAt: jobs.createdAt,
        updatedAt: jobs.updatedAt,
        version: sql<string | null>`${jobs.payload}->>'version'`,
        result: sql<{
          branch?: string;
          tag?: string;
          commit?: string;
        } | null>`${jobs.payload}->'result'`,
      })
      .from(jobs)
      .where(
        and(
          eq(jobs.showId, input.spaceId),
          input.recordingId ? eq(jobs.sessionId, input.recordingId) : undefined,
          input.documentId ? sql`${jobs.payload}->>'documentId' = ${input.documentId}` : undefined,
          input.status?.length ? inArray(jobs.status, input.status) : undefined,
          input.kinds?.length ? inArray(jobs.kind, input.kinds) : undefined,
        ),
      )
      .orderBy(desc(jobs.createdAt))
      .limit(input.limit);
    return rows.map((j) => ({
      id: j.id,
      kind: j.kind,
      recordingId: j.recordingId,
      documentId: j.kind === 'doc_fetch' || j.kind === 'doc_extract' ? j.documentId : null,
      status: j.status,
      progress: j.progress,
      error: j.error,
      createdAt: j.createdAt.toISOString(),
      finishedAt: j.status === 'done' || j.status === 'failed' ? j.updatedAt.toISOString() : null,
      release:
        j.kind === 'knowledge_export'
          ? {
              version: j.version ?? '',
              branch: j.result?.branch ?? null,
              tag: j.result?.tag ?? null,
              commit: j.result?.commit ?? null,
            }
          : null,
    }));
  },
});

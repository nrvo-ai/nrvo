// Orchestrators: the one agent per team that picks up requested cards. Registering issues its key
// (shown once) and retires the team's previous orchestrator. They run in the team's object.

import {
  conflict,
  defineOp,
  newScopedId,
  registerChangeEntity,
  scopeTopic,
  snapshot,
} from '@nrvo/kernel';
import { desc } from 'drizzle-orm';
import { activeOrchestrators, newAgentKey, requireOrchestrator } from '../agents.ts';
import { orchestrators } from '../schema.ts';
import { requireTeam, teamHomeOf, teamRef } from '../scopes.ts';

// The log keeps no key hash, and undo must not bring a retired key back to life.
registerChangeEntity('orchestrator', {
  table: orchestrators,
  revert: async () => {
    throw conflict('An orchestrator registration cannot be undone; register a new one.');
  },
} as never);

const publicRow = (row: typeof orchestrators.$inferSelect | undefined) => {
  if (!row) return null;
  const { keyHash: _k, ...rest } = row;
  return snapshot(rest);
};

defineOp({
  name: 'orchestrator.register',
  description:
    'Register this machine as the team’s orchestrator (teamId from teams_list). Returns orchestratorId and a key, shown once: keep it and send both on every orchestrator call. Replaces the team’s previous orchestrator, which stops working.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ teamId }) => teamRef(teamId),
  async run(ctx, { teamId, host }) {
    await requireTeam(ctx, teamId, 'write');
    const now = new Date();
    const old = await ctx.db
      .update(orchestrators)
      .set({ retiredAt: now })
      .where(activeOrchestrators(teamId))
      .returning();
    const { key, hash } = newAgentKey();
    const id = newScopedId('orc', teamRef(teamId));
    const [row] = await ctx.db
      .insert(orchestrators)
      .values({ id, teamId, userId: ctx.actor.user.id, keyHash: hash, host, lastSeenAt: now })
      .returning();
    for (const o of old)
      await ctx.record({
        entity: 'orchestrator',
        entityId: o.id,
        kind: 'update',
        summary: `Retired orchestrator on ${o.host}`,
        showId: teamId,
        teamId,
        before: publicRow({ ...o, retiredAt: null }),
        after: publicRow(o),
      });
    await ctx.record({
      entity: 'orchestrator',
      entityId: id,
      kind: 'create',
      summary: `Registered orchestrator on ${host}`,
      showId: teamId,
      teamId,
      before: null,
      after: publicRow(row),
    });
    ctx.publish(scopeTopic('team', teamId), { type: 'invalidate', entity: 'orchestrator', id });
    return { orchestratorId: id, key };
  },
});

defineOp({
  name: 'orchestrator.heartbeat',
  description:
    'Tell the service this orchestrator is alive (orchestratorId and key from orchestrator_register). Answers not found once a newer orchestrator replaced it.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ orchestratorId }) => teamHomeOf(orchestratorId),
  async run(ctx, { orchestratorId, key }) {
    await requireOrchestrator(ctx, orchestratorId, key);
    return { ok: true as const };
  },
});

defineOp({
  name: 'orchestrator.status',
  description:
    'Web: the team’s active orchestrator (its host and last call), or null when none is registered.',
  kind: 'read',
  surfaces: ['web'],
  home: ({ teamId }) => teamRef(teamId),
  async run(ctx, { teamId }) {
    await requireTeam(ctx, teamId, 'read');
    const [row] = await ctx.db
      .select({
        orchestratorId: orchestrators.id,
        host: orchestrators.host,
        lastSeenAt: orchestrators.lastSeenAt,
      })
      .from(orchestrators)
      .where(activeOrchestrators(teamId))
      .orderBy(desc(orchestrators.createdAt))
      .limit(1);
    return row ? { ...row, lastSeenAt: row.lastSeenAt?.toISOString() ?? null } : null;
  },
});

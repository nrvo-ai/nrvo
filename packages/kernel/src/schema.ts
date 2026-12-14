// The kernel's tables in every Durable Object that runs ops: the change log. Identity, tokens and
// teams live in the account object and are owned by the host, not here. Scope ids in a change
// (session, show, team) are plain ids: there are no cross-object foreign keys.
//
// Tables come from migrations generated from this file: each Workers app's Drizzle config includes
// it, so every Durable Object's migration set creates `changes`. Change it here, then regenerate
// every Workers app's sets (and the kernel's test set: `npm run db:generate -w @nrvo/kernel`).

import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { Via } from './contract.ts';
import type { ChangeEntity } from './register.ts';

const viaEnum = ['web', 'mcp', 'companion', 'worker', 'system'] as const satisfies readonly Via[];
/** Unix time in milliseconds, read as a Date. */
const ms = (name: string) => integer(name, { mode: 'timestamp_ms' });

export const changes = sqliteTable(
  'changes',
  {
    id: text('id').primaryKey(),
    at: ms('at').notNull(),
    /**
     * Order within one op call (0, 1, 2… in record order): `at` alone does not keep it. List an
     * object's changes by (at, seq, rowid): rowid breaks ties between ops in the same millisecond
     * (ops commit one at a time per object, so rowid follows commit order).
     */
    seq: integer('seq').notNull(),
    actorId: text('actor_id'),
    via: text('via', { enum: viaEnum }).notNull(),
    clientName: text('client_name'),
    tokenId: text('token_id'),
    op: text('op').notNull(),
    /** Owned by the module that registered it. */
    entity: text('entity').$type<ChangeEntity>().notNull(),
    entityId: text('entity_id').notNull(),
    kind: text('kind', { enum: ['create', 'update', 'delete'] }).notNull(),
    summary: text('summary').notNull(),
    sessionId: text('session_id'),
    /** Null only for team-level changes, which carry teamId instead. */
    showId: text('show_id'),
    teamId: text('team_id'),
    before: text('before', { mode: 'json' }),
    after: text('after', { mode: 'json' }),
    revertedAt: ms('reverted_at'),
    revertOf: text('revert_of'),
    /** Shared by every change one op call wrote. */
    groupId: text('group_id'),
  },
  (t) => [
    index('changes_at').on(t.at, t.seq),
    index('changes_session').on(t.sessionId, t.at, t.seq),
    index('changes_show').on(t.showId, t.at, t.seq),
    index('changes_team').on(t.teamId, t.at, t.seq),
    index('changes_entity').on(t.entity, t.entityId, t.at, t.seq),
    index('changes_entity_id').on(t.entityId, t.at, t.seq),
    index('changes_group').on(t.groupId),
    check('changes_scope', sql`show_id is not null or team_id is not null`),
  ],
);

export type ChangeRow = typeof changes.$inferSelect;

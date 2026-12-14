// The kernel's tables in every Durable Object that runs ops: the change log. Identity, tokens and
// teams live in the account object and are owned by the host, not here. Scope ids in a change
// (session, show, team) are plain ids: there are no cross-object foreign keys.
//
// Tables are created from DDL on start: an object runs KERNEL_CHANGES_DDL on construction, and it
// must match `changes` below. A versioned migration path is due before any data must be kept
// (plan 2).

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

/** Creates `changes` (idempotent). Run with `ctx.storage.sql.exec` in the object's constructor. */
export const KERNEL_CHANGES_DDL = `
CREATE TABLE IF NOT EXISTS changes (
  id text PRIMARY KEY NOT NULL,
  at integer NOT NULL,
  seq integer NOT NULL,
  actor_id text,
  via text NOT NULL,
  client_name text,
  token_id text,
  op text NOT NULL,
  entity text NOT NULL,
  entity_id text NOT NULL,
  kind text NOT NULL,
  summary text NOT NULL,
  session_id text,
  show_id text,
  team_id text,
  before text,
  after text,
  reverted_at integer,
  revert_of text,
  group_id text,
  CONSTRAINT changes_scope CHECK (show_id is not null or team_id is not null)
);
CREATE INDEX IF NOT EXISTS changes_at ON changes (at, seq);
CREATE INDEX IF NOT EXISTS changes_session ON changes (session_id, at, seq);
CREATE INDEX IF NOT EXISTS changes_show ON changes (show_id, at, seq);
CREATE INDEX IF NOT EXISTS changes_team ON changes (team_id, at, seq);
CREATE INDEX IF NOT EXISTS changes_entity ON changes (entity, entity_id, at, seq);
CREATE INDEX IF NOT EXISTS changes_entity_id ON changes (entity_id, at, seq);
CREATE INDEX IF NOT EXISTS changes_group ON changes (group_id);
`;

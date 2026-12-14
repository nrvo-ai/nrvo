// For tests of upgrades from the hand-written DDL (before generated migrations): the DDL the
// host and kernel ran in their object constructors up to commit 734f6a6, verbatim, and a
// comparable snapshot of a database's schema. Never imported by production code.

/** The host identity tables as `HOST_IDENTITY_DDL` created them. */
export const LEGACY_HOST_IDENTITY_DDL = `
CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY NOT NULL,
  email text NOT NULL UNIQUE,
  google_sub text UNIQUE,
  name text NOT NULL DEFAULT '',
  picture_url text,
  status text NOT NULL DEFAULT 'pending',
  is_superadmin integer NOT NULL DEFAULT false,
  created_at integer NOT NULL,
  last_login_at integer
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  id_hash text PRIMARY KEY NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at integer NOT NULL,
  expires_at integer NOT NULL,
  user_agent text
);
CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions (user_id);
CREATE TABLE IF NOT EXISTS teams (
  id text PRIMARY KEY NOT NULL,
  name text NOT NULL,
  created_at integer NOT NULL
);
CREATE TABLE IF NOT EXISTS team_members (
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL,
  joined_at integer NOT NULL,
  PRIMARY KEY (team_id, user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS team_one_owner ON team_members (team_id) WHERE role = 'owner';
CREATE INDEX IF NOT EXISTS team_members_user ON team_members (user_id);
CREATE TABLE IF NOT EXISTS team_invites (
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  email text NOT NULL,
  role text NOT NULL,
  invited_by text REFERENCES users(id) ON DELETE SET NULL,
  invited_at integer NOT NULL,
  PRIMARY KEY (team_id, email)
);
CREATE INDEX IF NOT EXISTS team_invites_email ON team_invites (email);
CREATE TABLE IF NOT EXISTS oauth_clients (
  id text PRIMARY KEY NOT NULL,
  name text NOT NULL,
  redirect_uris text NOT NULL,
  metadata text NOT NULL DEFAULT '{}',
  created_at integer NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_requests (
  id text PRIMARY KEY NOT NULL,
  client_id text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  state text,
  scope text NOT NULL DEFAULT '',
  resource text,
  created_at integer NOT NULL,
  expires_at integer NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash text PRIMARY KEY NOT NULL,
  client_id text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  scope text NOT NULL DEFAULT '',
  resource text,
  expires_at integer NOT NULL,
  used_at integer
);
CREATE TABLE IF NOT EXISTS api_tokens (
  id text PRIMARY KEY NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  name text NOT NULL,
  client_id text REFERENCES oauth_clients(id) ON DELETE CASCADE,
  grant_id text,
  token_hash text NOT NULL UNIQUE,
  prefix text NOT NULL,
  scope text NOT NULL DEFAULT '',
  created_at integer NOT NULL,
  last_used_at integer,
  expires_at integer,
  revoked_at integer
);
CREATE INDEX IF NOT EXISTS api_tokens_user ON api_tokens (user_id);
CREATE INDEX IF NOT EXISTS api_tokens_grant ON api_tokens (grant_id);
`;

/** The kernel change log as `KERNEL_CHANGES_DDL` created it. */
export const LEGACY_KERNEL_CHANGES_DDL = `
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

export interface TableSnapshot {
  columns: { name: string; type: string; notnull: number; dflt: string | null; pk: number }[];
  indexes: { name: string; unique: number; partial: number; columns: string[] }[];
  foreignKeys: { table: string; from: string; to: string; onDelete: string }[];
  checks: string[];
}

export type SchemaSnapshot = Record<string, TableSnapshot>;

/**
 * Every table's columns, indexes (unique, partial, columns), foreign keys and named CHECK
 * constraints, comparable between two databases built different ways. Drizzle's journal and the
 * runtime's own tables are left out; automatic index names are normalized.
 */
export function schemaSnapshot(sql: SqlStorage): SchemaSnapshot {
  const tables = sql
    .exec<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .toArray();
  const out: SchemaSnapshot = {};
  for (const t of tables) {
    const columns = sql
      .exec<TableSnapshot['columns'][number]>(
        `SELECT name, lower(type) AS type, "notnull", dflt_value AS dflt, pk FROM pragma_table_info('${t.name}') ORDER BY name`,
      )
      .toArray()
      .map((c) => ({
        ...c,
        dflt: c.dflt === null ? null : String(c.dflt).replace(/^'(.*)'$/, '$1'),
      }));
    const indexes = sql
      .exec<{ name: string; unique: number; partial: number; origin: string }>(
        `SELECT name, "unique", partial, origin FROM pragma_index_list('${t.name}')`,
      )
      .toArray()
      .map((i) => ({
        // A plain unique index and an inline UNIQUE (SQLite's automatic index) are the same rule.
        name: i.unique && !i.partial ? '<unique>' : i.origin === 'c' ? i.name : `<${i.origin}>`,
        unique: i.unique,
        partial: i.partial,
        columns: sql
          .exec<{ name: string }>(`SELECT name FROM pragma_index_info('${i.name}') ORDER BY seqno`)
          .toArray()
          .map((c) => c.name),
      }))
      .filter((i, n, all) => all.findIndex((j) => JSON.stringify(j) === JSON.stringify(i)) === n)
      .sort((a, b) => `${a.name}${a.columns}`.localeCompare(`${b.name}${b.columns}`));
    const foreignKeys = sql
      .exec<{ table: string; from: string; to: string; on_delete: string }>(
        `SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list('${t.name}')`,
      )
      .toArray()
      .map((f) => ({ table: f.table, from: f.from, to: f.to, onDelete: f.on_delete }))
      .sort((a, b) => `${a.from}`.localeCompare(`${b.from}`));
    const checks = [...t.sql.matchAll(/CONSTRAINT\s+["`]?(\w+)["`]?\s+CHECK/gi)]
      .map((m) => m[1]!)
      .sort();
    out[t.name] = { columns, indexes, foreignKeys, checks };
  }
  return out;
}

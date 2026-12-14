// Factory's own tables, on SQLite: account-side ones (schema/account.ts) live in the account
// object beside the host's identity tables, team-side ones (schema/team.ts) in each team object.
// Each side has its own migration set (drizzle/account, drizzle/team).

export * from './schema/account.ts';
export * from './schema/team.ts';

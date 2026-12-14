// @nrvo/kernel-pg: what every module and variant builds on — identity and teams, the ops
// registry, scopes and authorization hooks, the change log, realtime, jobs and embeddings.
// It knows no product nouns (shows, sessions, courses): variants register those.

import type { Sql } from 'postgres';
import { type BusMessage, type Topic, useBusSlimmer } from './bus.ts';
import { useDatabase } from './db.ts';
import { type RecordChange, useChangeHint, useInputAliases, useOpInputs } from './op.ts';
import type { Db, OpInputs } from './register.ts';

export * from './bus.ts';
export * from './changes.ts';
export * from './contract.ts';
export { db, KERNEL_SCHEMA, sqlClient } from './db.ts';
export * from './embeddings.ts';
export * from './errors.ts';
export * from './ids.ts';
export * from './jobs.ts';
export * from './op.ts';
export type * from './register.ts';
export * from './schema.ts';
export * from './scopes.ts';
export * from './text.ts';

export interface KernelConfig {
  /** The variant's Drizzle database (every module's tables) and its postgres-js client. */
  db: Db;
  sqlClient: Sql;
  /** Op name → Zod input schema, composed from the modules' contracts. */
  opInputs: OpInputs;
  /**
   * Other names callers may use for input fields, alias → field (e.g. { spaceId: 'showId' } when
   * the variant's word for a module's scope differs). Every op whose input has the field (and no
   * field of the alias's name) accepts the alias on every surface; MCP tools list it too.
   */
  inputAliases?: Readonly<Record<string, string>>;
  /** The message telling a scope's clients their change log moved (see useChangeHint). */
  changeHint?: (c: RecordChange) => [Topic, BusMessage] | null;
  /** A smaller stand-in for a message too big for NOTIFY (see useBusSlimmer). */
  busSlimmer?: (m: BusMessage) => BusMessage | null;
}

/** Wire the kernel to a variant. Call once at startup, before any op runs. */
export function configureKernel(config: KernelConfig): void {
  useDatabase(config.db, config.sqlClient);
  useOpInputs(config.opInputs);
  useInputAliases(config.inputAliases ?? {});
  if (config.changeHint) useChangeHint(config.changeHint);
  if (config.busSlimmer) useBusSlimmer(config.busSlimmer);
}

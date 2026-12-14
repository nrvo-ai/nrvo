// The object an op call is running in, for the parts of an op outside its transaction (`prepare`,
// `afterCommit`): the object's Worker env, its database and the caller's role there. Each object
// sets it around one `runOp` call (AsyncLocalStorage), so it never outlives the call and is never
// shared between objects or calls; no database handle lives at module level.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Db, ObjectRef, TeamRole } from '@nrvo/kernel';
import type { Env } from '../env.ts';
import type { SpaceRecord } from '../schema/space.ts';

/** Faults a test turns on in one object (never set outside tests). */
export interface TestFaults {
  /** The next start of a new space's object fails (spaces.create answers unavailable). */
  failNextSpaceInit?: boolean;
  /** The next report of a space to the account's index (upsertSpaceIndex) fails. */
  failNextIndexUpsert?: boolean;
}

export interface CurrentObject {
  env: Env;
  db: Db;
  /** The caller's role in the object's team (null in the account object). */
  role: TeamRole | null;
  /** The object's ref (null: the account object). */
  self: ObjectRef | null;
  faults?: TestFaults;
  /** In the account object: record a started space in the index (AccountObject.upsertSpaceIndex). */
  indexSpace?: (space: SpaceRecord) => Promise<void>;
}

const current = new AsyncLocalStorage<CurrentObject>();

/** Run `fn` (one op call) as running in object `o`. */
export const withCurrentObject = <T>(o: CurrentObject, fn: () => T): T => current.run(o, fn);

/** The object the current op call runs in; throws outside an op call. */
export function currentObject(): CurrentObject {
  const o = current.getStore();
  if (!o) throw new Error('No op call is running: currentObject() is for ops only.');
  return o;
}

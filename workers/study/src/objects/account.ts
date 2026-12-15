// Study's account object: the host's identity, sign-in, OAuth and tokens, Study's account-side
// tables (personal teams, the index of spaces) and the account ops (src/ops/account.ts and
// spaces.list / spaces.create). The router and the space objects reach the index through the RPC
// methods below.

import {
  AccountObjectBase,
  type HostConfig,
  type OpOutcome,
  teamMembers,
  teams,
  users,
} from '@nrvo/host';
import { type Actor, type Db, newId, type Surface } from '@nrvo/kernel';
import { eq, inArray } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle/account/migrations.js';
import { type Env, hostConfig } from '../env.ts';
import '../ops/index.ts';
import { personalTeams, spacesIndex } from '../schema/account.ts';
import type { SpaceRecord } from '../schema/space.ts';
import { type TestFaults, withCurrentObject } from './current.ts';

export class AccountObject extends AccountObjectBase<Env> {
  /** Faults a test turns on (runInDurableObject); never set otherwise. */
  readonly faults: TestFaults = {};

  hostConfig(): HostConfig {
    return hostConfig(this.env);
  }

  migrate(): Promise<void> {
    return migrate(this.db as never, migrations);
  }

  /**
   * Every account gets a hidden one-person team. Runs inside the sign-up transaction: write
   * through `db` only (never executeOp or the host's transaction, which would wait on itself).
   */
  override async onUserCreated(
    db: Db,
    user: { id: string; email: string; name: string },
  ): Promise<void> {
    const teamId = newId('team');
    await db.insert(teams).values({ id: teamId, name: `${user.name || user.email} (personal)` });
    await db.insert(teamMembers).values({ teamId, userId: user.id, role: 'owner' });
    await db.insert(personalTeams).values({ userId: user.id, teamId });
  }

  /** Account ops run with this object's env at hand (currentObject). */
  override runOp(name: string, input: unknown, actor: Actor, surface: Surface): Promise<OpOutcome> {
    const o = {
      env: this.env,
      db: this.db,
      role: null,
      self: null,
      faults: this.faults,
      indexSpace: (space: SpaceRecord) => this.upsertSpaceIndex(space),
    };
    return withCurrentObject(o, () => super.runOp(name, input, actor, surface));
  }

  /** The team that owns space `spaceId` (null: no such space). */
  async teamOfSpace(spaceId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ teamId: spacesIndex.teamId })
      .from(spacesIndex)
      .where(eq(spacesIndex.id, spaceId));
    return row?.teamId ?? null;
  }

  /**
   * A space object's report of its space (the outbox's `space.indexed` and `space.updated`):
   * marks the index row initialized and stores the space's latest record. Idempotent.
   */
  async upsertSpaceIndex(space: SpaceRecord): Promise<void> {
    if (this.faults.failNextIndexUpsert) {
      this.faults.failNextIndexUpsert = false;
      throw new Error('test fault: the index is unavailable');
    }
    await this.host.transaction(async () => {
      const set = { name: space.name, code: space.code, kind: space.kind, space };
      await this.db
        .insert(spacesIndex)
        .values({ id: space.id, teamId: space.teamId, initialized: true, ...set })
        .onConflictDoUpdate({ target: spacesIndex.id, set: { ...set, initialized: true } });
    });
  }

  /** Every started space (the feed sweep visits each). */
  async spaceIds(): Promise<string[]> {
    const rows = await this.db
      .select({ id: spacesIndex.id })
      .from(spacesIndex)
      .where(eq(spacesIndex.initialized, true));
    return rows.map((r) => r.id);
  }

  /** Display names of users by id (unknown ids are left out). */
  async userNames(ids: string[]): Promise<Record<string, string>> {
    if (!ids.length) return {};
    const rows = await this.db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(inArray(users.id, ids));
    return Object.fromEntries(rows.map((r) => [r.id, r.name]));
  }
}

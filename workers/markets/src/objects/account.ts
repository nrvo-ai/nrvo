// The market Worker's account object: the host's identity, sign-in, OAuth and tokens, the personal
// teams and the account ops (src/ops/account.ts). Desk objects reach it over RPC (userNames).

import {
  AccountObjectBase,
  type HostConfig,
  type OpOutcome,
  teamMembers,
  teams,
  users,
} from '@nrvo/host';
import { type Actor, type Db, newId, type Surface } from '@nrvo/kernel';
import { inArray } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle/account/migrations.js';
import { type Env, hostConfig } from '../env.ts';
import '../ops/index.ts';
import { personalTeams } from '../schema/account.ts';
import { withCurrentObject } from './current.ts';

export class AccountObject extends AccountObjectBase<Env> {
  hostConfig(): HostConfig {
    return hostConfig(this.env);
  }

  migrate(): Promise<void> {
    return migrate(this.db as never, migrations);
  }

  /**
   * Every account gets a hidden one-person team, and with it a desk of its own. Runs inside the
   * sign-up transaction: write through `db` only (never executeOp or the host's transaction,
   * which would wait on itself).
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
    return withCurrentObject({ env: this.env, db: this.db, role: null, self: null }, () =>
      super.runOp(name, input, actor, surface),
    );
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

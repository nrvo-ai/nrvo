// Factory's account object: the host's identity, sign-in, OAuth and tokens, Factory's
// account-side tables (personal teams, GitHub installations, install round trips, webhook
// deliveries) and the account ops (src/ops/account.ts).

import { AccountObjectBase, type HostConfig, teamMembers, teams } from '@nrvo/host';
import { type Db, newId } from '@nrvo/kernel';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle/account/migrations.js';
import { type Env, hostConfig } from '../env.ts';
import '../ops/index.ts';
import { personalTeams } from '../schema.ts';

export class AccountObject extends AccountObjectBase<Env> {
  hostConfig(): HostConfig {
    return hostConfig(this.env);
  }

  migrate(): Promise<void> {
    return migrate(this.db, migrations);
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
}

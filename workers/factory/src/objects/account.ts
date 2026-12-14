// Factory's account object: the host's identity, sign-in, OAuth and tokens, Factory's
// account-side tables (personal teams, GitHub installations, install round trips, webhook
// deliveries) and the account ops (src/ops/account.ts, installations.start/list). Team objects
// and the Worker reach its installations through the RPC methods below.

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
import { installations, installStates, personalTeams } from '../schema.ts';
import { withCurrentObject } from './current.ts';

export type InstallationRow = typeof installations.$inferSelect;
export type InstallStateRow = typeof installStates.$inferSelect;

/** What a claim of an installation for a team did (or why it was refused). */
export type ClaimResult =
  | { ok: true; before: InstallationRow | null; after: InstallationRow }
  | { ok: false; error: 'signin' | 'claimed' };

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

  /** Account ops run with this object's env at hand for their `prepare` (currentObject). */
  override runOp(name: string, input: unknown, actor: Actor, surface: Surface): Promise<OpOutcome> {
    return withCurrentObject({ env: this.env, db: this.db, role: null, self: null }, () =>
      super.runOp(name, input, actor, surface),
    );
  }

  /** The GitHub App installations team `teamId` claimed (suspended ones included). */
  async installationsOf(teamId: string): Promise<InstallationRow[]> {
    return this.db.select().from(installations).where(eq(installations.teamId, teamId));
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

  /** Take (delete and return) one install round trip: a state is good for one use only. */
  takeInstallState(state: string): Promise<InstallStateRow | null> {
    return this.host.transaction(async () => {
      const [row] = await this.db
        .delete(installStates)
        .where(eq(installStates.state, state))
        .returning();
      return row ?? null;
    });
  }

  /**
   * Claim installation `claim.installationId` for team `claim.teamId` on behalf of `claim.userId`,
   * who must still manage the team and whose team must be the only one to claim it. One
   * transaction; two claims of one installation take turns (the object's op queue).
   */
  claimInstallation(claim: {
    installationId: string;
    teamId: string;
    userId: string;
    accountLogin: string;
    accountType: 'User' | 'Organization';
  }): Promise<ClaimResult> {
    return this.host.transaction(async (): Promise<ClaimResult> => {
      const role = await this.roleIn(claim.userId, claim.teamId);
      // Still an admin of the team by the time GitHub sends them back.
      if (role !== 'owner' && role !== 'admin') return { ok: false, error: 'signin' };
      const [before] = await this.db
        .select()
        .from(installations)
        .where(eq(installations.id, claim.installationId));
      if (before?.teamId && before.teamId !== claim.teamId) return { ok: false, error: 'claimed' };
      const values = {
        teamId: claim.teamId,
        claimedBy: claim.userId,
        accountLogin: claim.accountLogin,
        accountType: claim.accountType,
      };
      const [after] = await this.db
        .insert(installations)
        .values({ id: claim.installationId, ...values })
        .onConflictDoUpdate({ target: installations.id, set: values })
        .returning();
      return { ok: true, before: before ?? null, after: after! };
    });
  }
}

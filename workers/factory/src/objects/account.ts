// Factory's account object: the host's identity, sign-in, OAuth and tokens, Factory's
// account-side tables (personal teams, GitHub installations, install round trips, webhook
// deliveries) and the account ops (src/ops/account.ts, installations.start). Team objects
// and the Worker reach its installations through the RPC methods below.

import {
  AccountObjectBase,
  type HostConfig,
  migrateWithBaseline,
  type OpOutcome,
  teamMembers,
  teams,
  users,
} from '@nrvo/host';
import { type Actor, type Db, newId, type Surface } from '@nrvo/kernel';
import { and, asc, eq, inArray } from 'drizzle-orm';
import migrations from '../../drizzle/account/migrations.js';
import { type Env, hostConfig } from '../env.ts';
import '../ops/index.ts';
import { NO_CONTEXT, routeEvent } from '../github/route.ts';
import {
  claimWaiters,
  installations,
  installStates,
  personalTeams,
  webhookDeliveries,
  webhookPayloadChunks,
} from '../schema.ts';
import { withCurrentObject } from './current.ts';

export type InstallationRow = typeof installations.$inferSelect;
export type InstallStateRow = typeof installStates.$inferSelect;

/**
 * What a claim of an installation for a team did (or why it was refused). `waiters` are the
 * GitHubEventFlow instances that were waiting for this claim: the caller wakes them.
 */
export type ClaimResult =
  | { ok: true; before: InstallationRow | null; after: InstallationRow; waiters: string[] }
  | { ok: false; error: 'signin' | 'claimed' };

/** An installation row as plain JSON (dates as ISO text): for a Workflow step's result. */
export type InstallationJson = Omit<InstallationRow, 'createdAt'> & { createdAt: string };

/** What an installation event did to the account's row (applyInstallationEvent). */
export interface InstallationChange {
  installationId: string;
  /** The team that claimed it (null: unclaimed, nothing more to do). */
  teamId: string | null;
  before: InstallationJson | null;
  after: InstallationJson;
}

/** Characters per stored payload piece: at most 1.5 MB of UTF-8, under SQLite's 2 MB row. */
const PAYLOAD_CHUNK = 512 * 1024;

const json = (row: InstallationRow): InstallationJson => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
});

/**
 * The account set's migration that creates the host's tables and the kernel's change log. Objects
 * made before it (by the host's old DDL) have them already: migrateWithBaseline marks it.
 */
export const ACCOUNT_BASELINE = '0003_wealthy_omega_sentinel';

export class AccountObject extends AccountObjectBase<Env> {
  hostConfig(): HostConfig {
    return hostConfig(this.env);
  }

  migrate(): Promise<void> {
    return migrateWithBaseline(this.db, this.ctx.storage, migrations, ACCOUNT_BASELINE);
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
      const waiting = await this.db
        .delete(claimWaiters)
        .where(eq(claimWaiters.installationId, claim.installationId))
        .returning({ id: claimWaiters.instanceId });
      return { ok: true, before: before ?? null, after: after!, waiters: waiting.map((w) => w.id) };
    });
  }

  /**
   * Store webhook delivery `deliveryId` (its event, installation and raw body) for its Workflow.
   * False when the id was stored already (GitHub redelivered it): nothing is written then.
   */
  recordDelivery(
    deliveryId: string,
    event: string,
    payload: string,
    installationId: string | null,
  ): Promise<boolean> {
    return this.host.transaction(async () => {
      const fresh = await this.db
        .insert(webhookDeliveries)
        .values({ id: deliveryId, event, installationId })
        .onConflictDoNothing()
        .returning({ id: webhookDeliveries.id });
      if (!fresh.length) return false;
      let seq = 0;
      for (let at = 0; at < payload.length || seq === 0; seq++) {
        let end = Math.min(at + PAYLOAD_CHUNK, payload.length);
        // Never between the two halves of a surrogate pair: a lone half is not storable text.
        if (end < payload.length && /[\uD800-\uDBFF]/.test(payload[end - 1]!)) end--;
        await this.db
          .insert(webhookPayloadChunks)
          .values({ deliveryId, seq, data: payload.slice(at, end) });
        at = end;
      }
      return true;
    });
  }

  /** A stored delivery's event, installation and arrival (ms; null: unknown delivery). */
  async deliveryInfo(
    deliveryId: string,
  ): Promise<{ event: string; installationId: string | null; receivedAt: number } | null> {
    const [row] = await this.db
      .select({
        event: webhookDeliveries.event,
        installationId: webhookDeliveries.installationId,
        receivedAt: webhookDeliveries.receivedAt,
      })
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.id, deliveryId));
    return row ? { ...row, receivedAt: row.receivedAt.getTime() } : null;
  }

  /**
   * Forget delivery `deliveryId` entirely (its row, body and any claim waiter of its instance):
   * its Workflow could not be started, so GitHub's next delivery of it starts clean.
   */
  async dropDelivery(deliveryId: string): Promise<void> {
    await this.host.transaction(async () => {
      await this.db
        .delete(webhookPayloadChunks)
        .where(eq(webhookPayloadChunks.deliveryId, deliveryId));
      await this.db.delete(claimWaiters).where(eq(claimWaiters.instanceId, deliveryId));
      await this.db.delete(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId));
    });
  }

  /** Workflow instance `instanceId` stopped waiting for installation `installationId`'s claim. */
  async dropClaimWaiter(installationId: string, instanceId: string): Promise<void> {
    await this.host.transaction(() =>
      this.db
        .delete(claimWaiters)
        .where(
          and(
            eq(claimWaiters.installationId, installationId),
            eq(claimWaiters.instanceId, instanceId),
          ),
        ),
    );
  }

  /** A stored delivery with its raw body (null: unknown, or its body was forgotten). */
  async delivery(
    deliveryId: string,
  ): Promise<{ event: string; installationId: string | null; payload: string } | null> {
    const info = await this.deliveryInfo(deliveryId);
    if (!info) return null;
    const pieces = await this.db
      .select({ data: webhookPayloadChunks.data })
      .from(webhookPayloadChunks)
      .where(eq(webhookPayloadChunks.deliveryId, deliveryId))
      .orderBy(asc(webhookPayloadChunks.seq));
    if (!pieces.length) return null;
    return { ...info, payload: pieces.map((p) => p.data).join('') };
  }

  /** Drop an applied delivery's body; its id stays, so a redelivery is still recognized. */
  async forgetDelivery(deliveryId: string): Promise<void> {
    await this.host.transaction(() =>
      this.db.delete(webhookPayloadChunks).where(eq(webhookPayloadChunks.deliveryId, deliveryId)),
    );
  }

  /** The account login of installation `installationId`, as its installation event stored it. */
  async accountOfInstallation(installationId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ login: installations.accountLogin })
      .from(installations)
      .where(eq(installations.id, installationId));
    return row?.login ?? null;
  }

  /** The team that claimed installation `installationId` (null: none yet). */
  async teamOfInstallation(installationId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ teamId: installations.teamId })
      .from(installations)
      .where(eq(installations.id, installationId));
    return row?.teamId ?? null;
  }

  /**
   * Workflow instance `instanceId` waits for installation `installationId` to be claimed: the
   * claim returns it among its waiters. When the installation was claimed meanwhile, its team is
   * returned and nothing is stored.
   */
  awaitClaim(installationId: string, instanceId: string): Promise<string | null> {
    return this.host.transaction(async () => {
      const teamId = await this.teamOfInstallation(installationId);
      if (teamId) return teamId;
      await this.db
        .insert(claimWaiters)
        .values({ installationId, instanceId })
        .onConflictDoNothing();
      return null;
    });
  }

  /**
   * Apply an `installation` or `installation_repositories` delivery to the installation's row
   * (created unclaimed when unknown; a claim is never changed here). Null when the delivery is
   * gone or names no installation. Its team (if any) records the change and its repos.
   */
  async applyInstallationEvent(deliveryId: string): Promise<InstallationChange | null> {
    const d = await this.delivery(deliveryId);
    if (!d) return null;
    const action = routeEvent(d.event, JSON.parse(d.payload), null, NO_CONTEXT).find(
      (a) => a.do === 'installation',
    );
    if (action?.do !== 'installation') return null;
    return this.host.transaction(async () => {
      const [before] = await this.db
        .select()
        .from(installations)
        .where(eq(installations.id, action.installationId));
      // GitHub deleting the installation suspends it here: its repos stop working at once.
      const suspended = action.deleted ? true : action.suspended;
      const update = {
        accountLogin: action.accountLogin,
        accountType: action.accountType,
        ...(suspended === undefined ? {} : { suspended }),
      };
      const [after] = await this.db
        .insert(installations)
        .values({ id: action.installationId, teamId: null, ...update })
        .onConflictDoUpdate({ target: installations.id, set: update })
        .returning();
      return {
        installationId: action.installationId,
        teamId: after!.teamId,
        before: before ? json(before) : null,
        after: json(after!),
      };
    });
  }
}

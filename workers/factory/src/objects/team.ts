// Factory's team object: one per team (ref `{ kind: 'team', id: teamId }`, named `team:<teamId>`),
// holding the team's repos, orchestrators, cards, leads, messages, issue links and pulls, and
// their change log. The team ops run here (src/ops); the Worker's install claim writes the team
// side through recordInstallationClaim.

import { type OpOutcome, objectName, ScopedObjectBase } from '@nrvo/host';
import {
  type Actor,
  AppError,
  changes,
  newScopedId,
  type ObjectRef,
  type Surface,
  scopeTopic,
  snapshot,
  type TeamRole,
} from '@nrvo/kernel';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle/team/migrations.js';
import type { Env } from '../env.ts';
import { upsertRepos } from '../github/repos.ts';
import '../ops/index.ts';
import type { InstallationRow } from './account.ts';
import { withCurrentObject } from './current.ts';

export class TeamObject extends ScopedObjectBase<Env> {
  migrate(): Promise<void> {
    return migrate(this.db, migrations);
  }

  /** Team ops run with this object's env, db and the caller's role at hand (currentObject). */
  override runOp(
    self: ObjectRef,
    name: string,
    input: unknown,
    actor: Actor,
    role: TeamRole,
    surface: Surface,
  ): Promise<OpOutcome> {
    return withCurrentObject({ env: this.env, db: this.db, role }, () =>
      super.runOp(self, name, input, actor, role, surface),
    );
  }

  /**
   * The team half of an install claim (the account object already gave the installation to this
   * team): bring in its repos and record the claim in the team's change log, in one transaction.
   */
  async recordInstallationClaim(
    teamId: string,
    claim: {
      actorId: string;
      before: InstallationRow | null;
      after: InstallationRow;
      repos: { id: string; fullName: string }[];
    },
  ): Promise<void> {
    const self: ObjectRef = { kind: 'team', id: teamId };
    const named = (this.ctx.id as { name?: string }).name;
    if (
      (named !== undefined && named !== objectName(self)) ||
      (this.self && this.self.id !== teamId)
    )
      throw new AppError('not_found', 'Not found.');
    const { after } = claim;
    await this.queue.run(() =>
      this.ctx.storage.transaction(async () => {
        await upsertRepos(this.db, self, after.id, claim.repos);
        await this.db.insert(changes).values({
          id: newScopedId('chg', self),
          at: new Date(),
          seq: 0,
          actorId: claim.actorId,
          via: 'web',
          op: 'installations.claim',
          entity: 'installation',
          entityId: after.id,
          kind: claim.before ? 'update' : 'create',
          summary: `Claimed GitHub App installation on ${after.accountLogin}`,
          showId: null,
          teamId,
          before: claim.before ? snapshot(claim.before) : null,
          after: snapshot(after),
          groupId: newScopedId('grp', self),
        });
      }),
    );
    this.bus.publish(scopeTopic('team', teamId), {
      type: 'invalidate',
      entity: 'installation',
      id: after.id,
    });
  }
}

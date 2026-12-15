// Factory's team object: one per team (ref `{ kind: 'team', id: teamId }`, named `team:<teamId>`),
// holding the team's repos, orchestrators, cards, leads, messages, issue links and pulls, and
// their change log. The team ops run here (src/ops), the install claim's team half included
// (installations.importRepos), and so do GitHub's events and PR checks (github/apply.ts), which
// the Workflows start through applyGitHubEvent and runPrCheck.

import { migrateWithBaseline, type OpOutcome, ScopedObjectBase } from '@nrvo/host';
import type { Actor, ObjectRef, Surface, TeamRole } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import migrations from '../../drizzle/team/migrations.js';
import type { Env } from '../env.ts';
import { parsePullId } from '../github/apply.ts';
import '../ops/index.ts';
import { repos } from '../schema.ts';
import { teamRef } from '../scopes.ts';
import type { InstallationChange } from './account.ts';
import { withCurrentObject } from './current.ts';

/**
 * The team set's migration that creates the kernel's change log. Objects made before it (by the
 * kernel's old DDL) have it already: migrateWithBaseline marks it.
 */
export const TEAM_BASELINE = '0002_stormy_fenris';

export class TeamObject extends ScopedObjectBase<Env> {
  migrate(): Promise<void> {
    return migrateWithBaseline(this.db, this.ctx.storage, migrations, TEAM_BASELINE);
  }

  /** Team ops run with this object's env, db, ref and the caller's role at hand (currentObject). */
  override runOp(
    self: ObjectRef,
    name: string,
    input: unknown,
    actor: Actor,
    role: TeamRole,
    surface: Surface,
  ): Promise<OpOutcome> {
    return withCurrentObject({ env: this.env, db: this.db, role, self }, () =>
      super.runOp(self, name, input, actor, role, surface),
    );
  }

  /** Internal ops run as the system the same way, with no role. */
  override runSystemOp(
    self: ObjectRef,
    name: string,
    input: unknown,
    clientName: string,
  ): Promise<OpOutcome> {
    return withCurrentObject({ env: this.env, db: this.db, role: null, self }, () =>
      super.runSystemOp(self, name, input, clientName),
    );
  }

  /**
   * Apply webhook delivery `deliveryId` (stored in the account object) to team `teamId`, as the
   * system (github.event). Once per delivery: a second call returns the first one's result.
   * `installation` is an installation event's change to the account's row.
   */
  applyGitHubEvent(
    teamId: string,
    deliveryId: string,
    installationId: string,
    installation: InstallationChange | null = null,
  ): Promise<OpOutcome> {
    const change = installation && { before: installation.before, after: installation.after };
    return this.runSystemOp(
      teamRef(teamId),
      'github.event',
      { teamId, deliveryId, installation: change },
      `GitHub installation ${installationId}`,
    );
  }

  /** Read pull `pullId` (`<repo id>#<number>`) again from GitHub, as the system (github.prCheck). */
  async runPrCheck(teamId: string, pullId: string): Promise<OpOutcome> {
    const ref = parsePullId(pullId);
    const [repo] = ref
      ? await this.db
          .select({ installationId: repos.installationId })
          .from(repos)
          .where(eq(repos.id, ref.repoId))
      : [];
    return this.runSystemOp(
      teamRef(teamId),
      'github.prCheck',
      { teamId, pullId },
      repo ? `GitHub installation ${repo.installationId}` : 'GitHub',
    );
  }
}

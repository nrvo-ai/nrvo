// Factory's team object: one per team (ref `{ kind: 'team', id: teamId }`), holding the team's
// repos, orchestrators, cards, leads, messages, issue links and pulls, and their change log.

import { ScopedObjectBase } from '@nrvo/host';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle/team/migrations.js';
import type { Env } from '../env.ts';
import '../ops/index.ts';

export class TeamObject extends ScopedObjectBase<Env> {
  migrate(): Promise<void> {
    return migrate(this.db, migrations);
  }
}

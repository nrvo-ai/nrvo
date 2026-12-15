// Where the router sends ops: the account object, the space object `space:<spaceId>` or the team
// object `team:<teamId>`. A space's team (for the caller's role) comes from the account's index of
// spaces; a space id the index does not know answers not_found, so a hand-edited id never reaches
// another team's space. A team object's team is itself (a caller with no role in it: not_found).

import { AppError, type RouterEnv } from '@nrvo/host';
import type { ObjectRef } from '@nrvo/kernel';
import type { Env } from './env.ts';
import { accountObject } from './objects/stubs.ts';

export const routerEnv = (env: Env): RouterEnv => ({
  ACCOUNT: env.ACCOUNT,
  objects: { space: env.SPACE, team: env.TEAM },
  async teamOf(home: ObjectRef): Promise<string> {
    if (home.kind === 'team') return home.id;
    const teamId = home.kind === 'space' ? await accountObject(env).teamOfSpace(home.id) : null;
    if (!teamId) throw new AppError('not_found', 'Not found.');
    return teamId;
  },
});

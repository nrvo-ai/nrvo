// Where the router sends ops: the account object, or the team object `team:<teamId>`. Used by
// the Worker's routes and by the install claim (github/setup.ts).

import { type RouterEnv, teamOfTeam } from '@nrvo/host';
import type { Env } from './env.ts';

export const routerEnv = (env: Env): RouterEnv => ({
  ACCOUNT: env.ACCOUNT,
  objects: { team: env.TEAM },
  teamOf: teamOfTeam,
});

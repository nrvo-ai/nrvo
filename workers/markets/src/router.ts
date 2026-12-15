// Where the router sends ops: the account object, or the desk object `desk:<teamId>`. A team has
// one desk, and the desk's id is the team's id, so the caller's role comes from the team the ref
// names; a team the caller is not in answers not_found before the desk is called.

import { AppError, type RouterEnv } from '@nrvo/host';
import type { ObjectRef } from '@nrvo/kernel';
import type { Env } from './env.ts';

export const routerEnv = (env: Env): RouterEnv => ({
  ACCOUNT: env.ACCOUNT,
  objects: { desk: env.DESK },
  async teamOf(home: ObjectRef): Promise<string> {
    if (home.kind !== 'desk') throw new AppError('not_found', 'Not found.');
    return home.id;
  },
});

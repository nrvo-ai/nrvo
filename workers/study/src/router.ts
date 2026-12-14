// Where the router sends ops: the account object, or the space object `space:<spaceId>`. A space's
// team (for the caller's role) comes from the account's index of spaces; a space id the index does
// not know answers not_found, so a hand-edited id never reaches another team's space.

import { AppError, type RouterEnv } from '@nrvo/host';
import type { ObjectRef } from '@nrvo/kernel';
import type { Env } from './env.ts';
import { accountObject } from './objects/stubs.ts';

export const routerEnv = (env: Env): RouterEnv => ({
  ACCOUNT: env.ACCOUNT,
  objects: { space: env.SPACE },
  async teamOf(home: ObjectRef): Promise<string> {
    const teamId = home.kind === 'space' ? await accountObject(env).teamOfSpace(home.id) : null;
    if (!teamId) throw new AppError('not_found', 'Not found.');
    return teamId;
  },
});

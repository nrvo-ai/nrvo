// Stubs of Study's objects, for RPC from the Worker or another object. Type-only imports of the
// classes, so op modules can call an object without importing (and so registering) it.

import { ACCOUNT_NAME, objectName } from '@nrvo/host';
import type { Env } from '../env.ts';
import type { AccountObject } from './account.ts';
import type { SpaceObject } from './space.ts';

/** The account object's stub, with Study's RPC methods. */
export const accountObject = (env: Pick<Env, 'ACCOUNT'>): DurableObjectStub<AccountObject> =>
  env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT_NAME));

/** Space `spaceId`'s object stub (`space:<spaceId>`), with its RPC methods. */
export const spaceObject = (
  env: Pick<Env, 'SPACE'>,
  spaceId: string,
): DurableObjectStub<SpaceObject> =>
  env.SPACE.get(env.SPACE.idFromName(objectName({ kind: 'space', id: spaceId })));

// Stubs of Factory's objects, for RPC from the Worker or from another object. Type-only imports
// of the classes, so op modules can call an object without importing (and so registering) it.

import { ACCOUNT_NAME } from '@nrvo/host';
import type { Env } from '../env.ts';
import type { AccountObject } from './account.ts';

/** The account object's stub, with Factory's RPC methods. */
export const accountObject = (env: Pick<Env, 'ACCOUNT'>): DurableObjectStub<AccountObject> =>
  env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT_NAME));

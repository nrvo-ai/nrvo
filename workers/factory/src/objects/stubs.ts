// Stubs of Factory's objects, for RPC from the Worker, a Workflow or another object. Type-only
// imports of the classes, so op modules can call an object without importing (and so
// registering) it.

import { ACCOUNT_NAME, objectName } from '@nrvo/host';
import type { Env } from '../env.ts';
import type { AccountObject } from './account.ts';
import type { TeamObject } from './team.ts';

/** The account object's stub, with Factory's RPC methods. */
export const accountObject = (env: Pick<Env, 'ACCOUNT'>): DurableObjectStub<AccountObject> =>
  env.ACCOUNT.get(env.ACCOUNT.idFromName(ACCOUNT_NAME));

/** Team `teamId`'s object stub (`team:<teamId>`), with its RPC methods. */
export const teamObject = (env: Pick<Env, 'TEAM'>, teamId: string): DurableObjectStub<TeamObject> =>
  env.TEAM.get(env.TEAM.idFromName(objectName({ kind: 'team', id: teamId })));

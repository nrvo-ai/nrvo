// The market Worker's tenancy: teams (one hidden personal team per user, plus shared ones), each
// with one desk whose id is the team's id. Team owners and admins manage a desk, members read and
// write it. Missing access answers not_found, as everywhere.
//
// In a desk object, a caller's role is the role the router read for this call (`ctx.role`), never
// cached here, and it says nothing about any other desk.

import {
  type AccessLevel,
  type ObjectRef,
  registerScopeKind,
  requireScope,
  type ScopeCtx,
  type TeamRole,
} from '@nrvo/kernel';
import { currentObject } from './objects/current.ts';

export const accessOf = (role: TeamRole | null): AccessLevel | null =>
  role === 'owner' || role === 'admin' ? 'manage' : role ? 'write' : null;

/** Team `teamId`'s desk. */
export const deskRef = (teamId: string): ObjectRef => ({ kind: 'desk', id: teamId });

// A desk object holds one team's desk. It needs no row: the desk exists for every team, and its
// object starts on the first op that names it.
registerScopeKind<null>('desk', {
  label: 'Desk',
  async resolve(_ctx, id) {
    if (currentObject().self?.id !== id) return null;
    return { teamId: id, parent: { kind: 'team', id }, row: null };
  },
  async access(ctx) {
    if (ctx.actor.device) return null;
    return accessOf(ctx.role);
  },
  denied: (need) =>
    need === 'manage' ? 'Only the team’s owners and admins can do this.' : 'No access.',
});

/** The caller's access to desk `deskId`, if at least `need` (desk objects only). */
export async function requireDesk(
  ctx: ScopeCtx,
  deskId: string,
  need: AccessLevel,
): Promise<AccessLevel> {
  const { access } = await requireScope<null>(ctx, deskRef(deskId), need);
  return access;
}

/** The scope context of a `prepare` (before the transaction), from the current object. */
export function preparing(actor: ScopeCtx['actor']): ScopeCtx {
  const { db, role } = currentObject();
  return { actor, db, role };
}

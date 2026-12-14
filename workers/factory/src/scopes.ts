// Factory's tenancy inside a team object: the team itself and its cards. Team owners and admins
// manage (`manage`: approve held messages, retire leads, move cards); members read and write
// (create cards, run orchestrators). The caller's role is the one the router read from the account
// object for this call (`ctx.role`), never cached here. Missing access answers not_found.

import {
  type AccessLevel,
  atLeast,
  forbidden,
  homeOfId,
  notFound,
  type ObjectRef,
  registerScopeKind,
  requireScope,
  type ScopeCtx,
  type TeamRole,
} from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { currentObject } from './objects/current.ts';
import { cards } from './schema.ts';

export type { TeamRole };
export type CardRow = typeof cards.$inferSelect;

/** Team `teamId`'s object. */
export const teamRef = (teamId: string): ObjectRef => ({ kind: 'team', id: teamId });

/**
 * The team object a scoped id (card, lead, orchestrator, message, change) names: an op's `home`.
 * An unscoped id, or one naming anything but a team, has no home here (not_found).
 */
export function teamHomeOf(id: string): ObjectRef {
  const home = homeOfId(id);
  if (home?.kind !== 'team') throw notFound('Item');
  return home;
}

export const accessOf = (role: TeamRole | null): AccessLevel | null =>
  role === 'owner' || role === 'admin' ? 'manage' : role ? 'write' : null;

/** Devices never act on a team; everyone else has what their role gives. */
const accessIn = (ctx: ScopeCtx): AccessLevel | null =>
  ctx.actor.device ? null : accessOf(ctx.role);

// A team object holds one team: the scope exists whenever the call reached it.
registerScopeKind<{ id: string }>('team', {
  label: 'Team',
  async resolve(_ctx, id) {
    return { teamId: id, parent: null, row: { id } };
  },
  async access(ctx) {
    return accessIn(ctx);
  },
  denied: (need) => `This needs the ${need === 'manage' ? 'admin' : 'member'} role.`,
});

registerScopeKind<CardRow>('card', {
  label: 'Card',
  async resolve(ctx, id) {
    const [card] = await ctx.db.select().from(cards).where(eq(cards.id, id));
    return card
      ? { teamId: card.teamId, parent: { kind: 'team', id: card.teamId }, row: card }
      : null;
  },
  async access(ctx) {
    return accessIn(ctx);
  },
  denied: (need) =>
    need === 'manage' ? 'Only the team’s owners and admins can do this.' : 'No access.',
});

/** The caller's role in the team they may use at level `need`; otherwise not_found or forbidden. */
export async function requireTeam(
  ctx: ScopeCtx,
  teamId: string,
  need: AccessLevel,
): Promise<{ teamId: string; role: TeamRole }> {
  if (ctx.actor.device) throw forbidden();
  // The role is the caller's in this object's team: it says nothing about any other team.
  if (currentObject().self?.id !== teamId) throw notFound('Team');
  const have = accessOf(ctx.role);
  if (!have) throw notFound('Team');
  if (!atLeast(have, need)) throw forbidden('This needs the admin role.');
  return { teamId, role: ctx.role! };
}

/** A card the actor may access (missing access answers not_found). */
export async function requireCard(
  ctx: ScopeCtx,
  cardId: string,
  need: AccessLevel,
): Promise<CardRow> {
  const { info } = await requireScope<CardRow>(ctx, { kind: 'card', id: cardId }, need);
  return info.row;
}

/** A team's GitHub App installation, as the account object reports it (installationsOf). */
export interface TeamInstallation {
  id: string;
  suspended: boolean;
}

/** Whether a repo came with an installation the team claimed. */
export const repoOfTeam = (installs: TeamInstallation[], repo: { installationId: string }) =>
  installs.some((i) => i.id === repo.installationId);

/**
 * Whether a repo still belongs to an installation the team claimed and GitHub has not suspended.
 * A reinstall can move a repo to another team's installation: what was granted on it stops.
 */
export const repoIsLive = (installs: TeamInstallation[], repo: { installationId: string }) =>
  installs.some((i) => i.id === repo.installationId && !i.suspended);

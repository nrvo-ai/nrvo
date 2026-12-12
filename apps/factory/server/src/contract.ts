// Factory's op inputs and outputs. Web-safe: zod and types only. Later tasks add the board's ops.

import { z } from 'zod';

const Id = z.string().min(1).max(64);
const Email = z.string().trim().min(3).max(320);

export const factoryOpInputs = {
  'me.get': z.object({}),
  'teams.list': z.object({}),
  'teams.get': z.object({ teamId: Id.describe('Team id from teams_list.') }),
  'teams.create': z.object({ name: z.string().trim().min(1).max(120) }),
  'teams.rename': z.object({ teamId: Id, name: z.string().trim().min(1).max(120) }),
  'teams.invite': z.object({ teamId: Id, email: Email, role: z.enum(['admin', 'member']) }),
  'teams.revokeInvite': z.object({ teamId: Id, email: Email }),
  'teams.setRole': z.object({ teamId: Id, userId: Id, role: z.enum(['admin', 'member']) }),
  'teams.removeMember': z.object({ teamId: Id, userId: Id }),
  'teams.leave': z.object({ teamId: Id }),
  'tokens.list': z.object({}),
  'tokens.create': z.object({ name: z.string().trim().min(1).max(80) }),
  'tokens.revoke': z.object({ tokenId: Id }),
  'changes.list': z.object({
    teamId: Id,
    limit: z.number().int().min(1).max(200).default(50),
  }),
  'changes.revert': z.object({ changeId: Id.describe('Change id from changes_list.') }),
};

export type TeamRole = 'owner' | 'admin' | 'member';

export interface TeamSummary {
  id: string;
  name: string;
  role: TeamRole;
  /** True for your hidden one-person team. */
  personal: boolean;
}

export interface TeamDetail {
  id: string;
  name: string;
  role: TeamRole;
  personal: boolean;
  createdAt: string;
  members: {
    userId: string;
    /** Empty for other members when you are only a member yourself. */
    email: string;
    name: string;
    role: TeamRole;
    joinedAt: string;
  }[];
  invites: { email: string; role: 'admin' | 'member'; invitedAt: string }[];
}

export interface TokenInfo {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface ChangeSummary {
  id: string;
  at: string;
  op: string;
  entity: string;
  entityId: string;
  kind: 'create' | 'update' | 'delete';
  summary: string;
  via: string;
  clientName: string | null;
  actorName: string | null;
  revertedAt: string | null;
}

export interface FactoryOpOutputs {
  'me.get': {
    user: { id: string; email: string; name: string; isSuperadmin: boolean; status: string };
    personalTeamId: string | null;
  };
  'teams.list': TeamSummary[];
  'teams.get': TeamDetail;
  'teams.create': TeamSummary;
  'teams.rename': TeamSummary;
  'teams.invite': TeamDetail;
  'teams.revokeInvite': TeamDetail;
  'teams.setRole': TeamDetail;
  'teams.removeMember': TeamDetail;
  'teams.leave': { left: true };
  'tokens.list': TokenInfo[];
  'tokens.create': { token: string; tokenInfo: TokenInfo };
  'tokens.revoke': { revoked: true };
  'changes.list': ChangeSummary[];
  'changes.revert': { changeId: string };
}
export type FactoryCompactOpOutputs = Record<never, never>;
export type FactoryOpName = keyof typeof factoryOpInputs;

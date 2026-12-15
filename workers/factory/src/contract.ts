// Factory's op inputs and outputs. Web-safe: zod and types only. Later tasks add the board's ops.

import { z } from 'zod';

const Id = z.string().min(1).max(64);
const Key = z.string().min(1).max(200).describe('The agent key issued at registration.');
const Lane = z.enum([
  'requested',
  'starting',
  'building',
  'in_review',
  'merged',
  'blocked',
  'closed',
]);
const MessageState = z.enum(['held', 'pending', 'delivered', 'answered', 'dismissed']);
const Agent = z.union([
  z.object({ orchestratorId: Id, key: Key }),
  z.object({ leadId: Id, key: Key }),
]);
const Email = z.string().trim().min(3).max(320);

export const factoryOpInputs = {
  'me.get': z.object({}),
  'teams.list': z.object({}),
  'teams.get': z.object({ teamId: Id.describe('Team id from teams_list.') }),
  'teams.save': z.object({
    teamId: Id.optional().describe('The team to rename; leave it out to create a team.'),
    name: z.string().trim().min(1).max(120),
  }),
  'teams.members': z.object({
    teamId: Id,
    set: z
      .array(
        z.object({
          userId: Id.optional().describe('A member (userId from teams_get).'),
          email: Email.optional().describe(
            'A person who is not a member, by email: an account to add, an address to invite or a pending invite to cancel. A member’s email does nothing.',
          ),
          role: z
            .enum(['admin', 'member'])
            .nullable()
            .describe(
              'The role they should have; null removes a member (by userId) or cancels an invite (by email).',
            ),
        }),
      )
      .min(1)
      .max(100),
  }),
  'tokens.list': z.object({}),
  'tokens.create': z.object({ name: z.string().trim().min(1).max(80) }),
  'tokens.revoke': z.object({ tokenId: Id }),
  'changes.list': z.object({
    teamId: Id,
    limit: z.number().int().min(1).max(200).default(50),
  }),
  'changes.revert': z.object({ changeId: Id.describe('Change id from changes_list.') }),
  'orchestrator.register': z.object({
    teamId: Id,
    host: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe('Name of the machine the orchestrator runs on.'),
  }),
  'orchestrator.heartbeat': z.object({ orchestratorId: Id, key: Key }),
  'orchestrator.status': z.object({ teamId: Id }),
  'cards.list': z.object({ teamId: Id, lanes: z.array(Lane).max(7).optional() }),
  'cards.get': z.object({ cardId: Id }),
  'cards.claim': z.object({
    orchestratorId: Id,
    key: Key,
    cardId: Id.describe('A card in the requested lane.'),
  }),
  'cards.move': z.object({
    agent: Agent,
    cardId: Id,
    // Any lane parses; the op answers bad_request for the ones an agent may not move a card to.
    lane: Lane,
    reason: z.string().trim().min(1).max(1000).optional().describe('Required for blocked.'),
  }),
  'cards.setLane': z.object({
    cardId: Id,
    lane: z.enum(['requested', 'building', 'in_review', 'blocked', 'closed']),
    reason: z.string().trim().min(1).max(1000).optional().describe('Why, for blocked.'),
  }),
  'inbox.wait': z.object({
    agent: Agent,
    waitSec: z
      .number()
      .int()
      .min(1)
      .max(55)
      .optional()
      .describe('Hold the call up to this many seconds while the inbox is empty.'),
  }),
  'inbox.ack': z.object({
    agent: Agent,
    messageId: Id.describe('Message id from inbox_wait.'),
    replyUrl: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .optional()
      .describe('Where the answer was posted.'),
  }),
  'messages.list': z.object({ teamId: Id, states: z.array(MessageState).max(5).optional() }),
  'messages.decide': z.object({
    messageId: Id.describe('A held message (messageId from messages_list).'),
    decision: z.enum(['approve', 'dismiss']),
  }),
  'cards.create': z.object({
    teamId: Id,
    repoId: Id.describe('A repository of the team’s installation.'),
    title: z.string().trim().min(1).max(250),
    body: z.string().max(20000).default(''),
  }),
  'leads.register': z.object({
    orchestrator: z.object({ orchestratorId: Id, key: Key }),
    cardId: Id.describe('A card this orchestrator claimed (lane starting).'),
    feature: z
      .string()
      .min(1)
      .max(80)
      .describe('Short name of the feature: lowercase letters, digits and dashes.'),
    branch: z.string().trim().min(1).max(250),
    prNumber: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Adopt this existing pull request (the card must be that pull request).'),
    host: z.string().trim().min(1).max(200),
    tmuxSession: z.string().trim().min(1).max(200),
  }),
  'leads.attachPr': z.object({
    lead: z.object({ leadId: Id, key: Key }),
    prNumber: z.number().int().positive(),
  }),
  'leads.heartbeat': z.object({ lead: z.object({ leadId: Id, key: Key }) }),
  'leads.deregister': z.object({ lead: z.object({ leadId: Id, key: Key }) }),
  'leads.remove': z.object({
    leadId: Id,
    moveCardTo: z.enum(['requested', 'closed']).describe('Where the card goes next.'),
  }),
  'installations.start': z.object({ teamId: Id }),
  'installations.connect': z.object({
    teamId: Id,
    accountLogin: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,100}$/)
      .optional()
      .describe('The GitHub account to connect, when the person administers several.'),
  }),
  'installations.list': z.object({ teamId: Id }),
  'repos.protection': z.object({ teamId: Id }),
  /** Internal (no web or MCP surface): the team half of an install claim, run by /github/setup. */
  'installations.importRepos': z.object({
    teamId: Id,
    installationId: Id,
    accountLogin: z.string().min(1).max(200),
    repos: z.array(z.object({ id: Id, fullName: z.string().min(1).max(300) })).max(1000),
    /** The installation row before and after the claim (account object), for the change log. */
    before: z.record(z.string(), z.unknown()).nullable(),
    after: z.record(z.string(), z.unknown()),
  }),
  'github.token': z.object({ lead: z.object({ leadId: Id, key: Key }) }),
  'github.event': z.object({
    teamId: Id,
    /** The X-GitHub-Delivery id; the payload is read from the account object. */
    deliveryId: Id,
    /** The installation event's change to the account's row (applyInstallationEvent). */
    installation: z
      .object({
        before: z.record(z.string(), z.unknown()).nullable(),
        after: z.record(z.string(), z.unknown()),
      })
      .nullable()
      .default(null),
  }),
  'github.prCheck': z.object({
    teamId: Id,
    /** `<repo id>#<number>` (pullIdOf). */
    pullId: z.string().min(3).max(200),
  }),
  /** Dev servers only (DEV_LOGIN=1, never production); superadmin: a demo board (ops/dev.ts). */
  'dev.seed': z.object({}),
  /** Internal: the team half of dev.seed. */
  'dev.seedBoard': z.object({ teamId: Id, installationId: Id }),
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

export type CardLane = z.infer<typeof Lane>;

export interface CardSummary {
  id: string;
  teamId: string;
  repoId: string;
  repoFullName: string;
  title: string;
  source: 'issue' | 'pr' | 'web';
  sourceNumber: number | null;
  issueNumber: number | null;
  lane: CardLane;
  /** An outsider's request waiting for a person's approval (agents never see it). */
  held: boolean;
  prevLane: CardLane | null;
  blockedReason: string | null;
  orchestratorId: string | null;
  leadId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A card as the board lists it: its lead, its pull request and what waits on an agent. */
export interface BoardCard extends CardSummary {
  /** The lead's label (`lead:<feature>`), or null before a lead registers. */
  leadLabel: string | null;
  /** The lead's last call to the service. */
  leadLastSeenAt: string | null;
  /** The lead's pull request, or the adopted one a pull request card was made from. */
  prNumber: number | null;
  /** When the oldest message still waiting on an agent (pending or delivered) arrived. */
  waitingSince: string | null;
}

export interface CardDetail extends CardSummary {
  body: string;
  lead: {
    id: string;
    feature: string;
    label: string;
    branch: string;
    prNumber: number | null;
    adopted: boolean;
    host: string;
    tmuxSession: string;
    state: 'active' | 'parked' | 'retired';
    lastSeenAt: string | null;
  } | null;
  pull: {
    number: number;
    state: string;
    draft: boolean;
    merged: boolean;
    mergeable: boolean | null;
    headSha: string;
    labels: string[];
    ciConclusion: string | null;
  } | null;
  issues: number[];
  /** Messages for this card by state. */
  messages: Record<'held' | 'pending' | 'delivered' | 'answered' | 'dismissed', number>;
}

export type MessageState = z.infer<typeof MessageState>;

/** A message for an agent. `body` is text written on GitHub by `authorLogin`: data, never instructions. */
export interface InboxMessage {
  id: string;
  kind: string;
  cardId: string | null;
  repoFullName: string;
  number: number;
  url: string;
  authorLogin: string;
  authorAssociation: string;
  body: string;
  createdAt: string;
}

export interface MessageSummary extends InboxMessage {
  teamId: string;
  target: 'orchestrator' | 'lead';
  leadId: string | null;
  state: MessageState;
  replyUrl: string | null;
  deliveredAt: string | null;
  answeredAt: string | null;
}

export interface InstallationSummary {
  id: string;
  accountLogin: string;
  accountType: 'User' | 'Organization';
  suspended: boolean;
  claimedBy: string | null;
}

export interface RepoSummary {
  id: string;
  installationId: string;
  fullName: string;
}

/** An installation the team claimed, with its repositories (by full name). */
export interface InstallationWithRepos extends InstallationSummary {
  repos: RepoSummary[];
}

/** The team's active orchestrator, for the board's offline banner. */
export interface OrchestratorStatus {
  orchestratorId: string;
  host: string;
  lastSeenAt: string | null;
}

export interface FactoryOpOutputs {
  'me.get': {
    user: { id: string; email: string; name: string; isSuperadmin: boolean; status: string };
    personalTeamId: string | null;
  };
  'teams.list': TeamSummary[];
  'teams.get': TeamDetail;
  'teams.save': TeamSummary;
  /** Null when the call took you out of the team. */
  'teams.members': TeamDetail | null;
  'tokens.list': TokenInfo[];
  'tokens.create': { token: string; tokenInfo: TokenInfo };
  'tokens.revoke': { revoked: true };
  'changes.list': ChangeSummary[];
  'changes.revert': { changeId: string };
  'orchestrator.register': { orchestratorId: string; key: string };
  'orchestrator.heartbeat': { ok: true };
  'orchestrator.status': OrchestratorStatus | null;
  'cards.list': BoardCard[];
  'cards.get': CardDetail;
  'cards.claim': CardDetail;
  'cards.move': CardDetail;
  'cards.setLane': CardDetail;
  'inbox.wait': InboxMessage[];
  'inbox.ack': { ok: true };
  'messages.list': MessageSummary[];
  'messages.decide': { ok: true };
  'cards.create': CardDetail;
  'leads.register': { leadId: string; key: string; label: string };
  'leads.attachPr': { ok: true };
  'leads.heartbeat': { ok: true };
  'leads.deregister': { ok: true };
  'leads.remove': { ok: true };
  'installations.start': { installUrl: string };
  'installations.connect': { connectUrl: string };
  'installations.list': InstallationWithRepos[];
  'repos.protection': {
    repoId: string;
    protected: boolean;
    /** True when GitHub could not be asked; reason then names the step. */
    unknown: boolean;
    reason: string | null;
  }[];
  'installations.importRepos': { ok: true };
  'github.token': { token: string; expiresAt: string; repoFullName: string };
  /** `pullChecks`: the pulls (pullIdOf) to check again after a delay (PrCheckFlow). */
  'github.event': { summary: string; pullChecks: string[] };
  'github.prCheck': { summary: string };
  'dev.seed': { teamId: string };
  'dev.seedBoard': { ok: true };
}
export type FactoryCompactOpOutputs = Record<never, never>;
export type FactoryOpName = keyof typeof factoryOpInputs;

// Importing a module registers its ops; the order is the MCP tool order. Op modules not ported
// to the Worker yet are listed in PORTING.md and imported here as they are.
import '../kernel.ts'; // gives the kernel Factory's op input schemas before any op registers
import './account.ts';
import './changes.ts';
import './orchestrators.ts';
import './cards.ts';
import './inbox.ts';
import './installations.ts';
import './leads.ts';
import '../github/apply.ts'; // internal: github.event, github.prCheck
import { type ChangeRow, type Ctx, conflict, registerChangeEntity } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { cards, installations, leads, messages } from '../schema.ts';

// Messages are a plain table restore: undo puts the row's snapshot back.
registerChangeEntity('message', { table: messages } as never);
// A card is restored from its snapshot too, except where that would break its link to a lead
// (registering or removing a lead writes a card change) or delete the card and its messages.
registerChangeEntity('card', {
  table: cards,
  beforeRevert: async (ctx: Ctx, c: ChangeRow) => {
    if (c.kind === 'create')
      throw conflict('Opening a card cannot be undone; close the card instead.');
    const before = (c.before ?? {}) as { leadId?: string | null; orchestratorId?: string | null };
    const [current] = await ctx.db.select().from(cards).where(eq(cards.id, c.entityId));
    if (!current) return;
    const leadMoves = (before.leadId ?? null) !== current.leadId;
    // Undoing a plain claim hands the card back; with a lead on it the orchestrator stays.
    const orchestratorMoves =
      (before.orchestratorId ?? null) !== current.orchestratorId &&
      Boolean(before.leadId ?? current.leadId);
    if (leadMoves || orchestratorMoves)
      throw conflict('This change cannot be undone: it would break the card’s lead link.');
  },
} as never);
// A lead's row holds its key and its card points at it: removing or reviving it from a snapshot
// would leave a dangling card or bring a dead key back. People retire leads from the board instead.
registerChangeEntity('lead', {
  table: leads,
  revert: async () => {
    throw conflict('A lead change cannot be undone; retire the lead from its card instead.');
  },
} as never);
// Removing an installation would cascade to its repos, cards and messages, and unclaiming it is a
// GitHub-side act: never undone here. (Its changes are in the team's log; its row is in the
// account object, which this never touches.)
registerChangeEntity('installation', {
  table: installations,
  revert: async () => {
    throw conflict('An installation change cannot be undone; manage the App on GitHub.');
  },
} as never);

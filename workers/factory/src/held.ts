// Held cards: an outsider's request waits, hidden from agents, until a person approves it on the
// web (messages.approve) or a trusted person asks for it on GitHub (the event router). Both
// release it here, inside the team object's op transaction.

import { type Ctx, type Db, scopeTopic, snapshot, type Topic } from '@nrvo/kernel';
import { and, eq } from 'drizzle-orm';
import { cards, messages } from './schema.ts';

/** Where releaseCard writes its change log rows and realtime messages (an op's ctx). */
export type ReleaseSink = Pick<Ctx, 'record' | 'publish'>;

/**
 * A held card is let through: it stops being held and its held new_request messages go to the
 * orchestrator. `who` completes the change summaries ("approved by ...").
 */
export async function releaseCard(
  db: Db,
  cardId: string,
  sink: ReleaseSink,
  who: string,
): Promise<void> {
  const [before] = await db.select().from(cards).where(eq(cards.id, cardId));
  if (!before?.held) return;
  const [after] = await db
    .update(cards)
    .set({ held: false, updatedAt: new Date() })
    .where(eq(cards.id, cardId))
    .returning();
  await sink.record({
    entity: 'card',
    entityId: cardId,
    kind: 'update',
    summary: `Card ${after!.title} approved by ${who}`,
    showId: null,
    teamId: after!.teamId,
    before: snapshot(before),
    after: snapshot(after),
  });
  const note = (topic: Topic, entity: string, id: string) =>
    sink.publish(topic, { type: 'invalidate', entity, id });
  note(scopeTopic('team', after!.teamId), 'card', cardId);
  const held = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.cardId, cardId),
        eq(messages.kind, 'new_request'),
        eq(messages.state, 'held'),
      ),
    );
  for (const m of held) {
    const [freed] = await db
      .update(messages)
      .set({ state: 'pending' })
      .where(and(eq(messages.id, m.id), eq(messages.state, 'held')))
      .returning();
    if (!freed) continue;
    await sink.record({
      entity: 'message',
      entityId: m.id,
      kind: 'update',
      summary: `Released the held request on ${m.repoFullName}#${m.number} (${who})`,
      showId: null,
      teamId: m.teamId,
      before: snapshot(m),
      after: snapshot(freed),
    });
    note(scopeTopic('team', m.teamId), 'message', m.id);
    note(scopeTopic('orchestrator', m.teamId), 'message', m.id);
  }
}

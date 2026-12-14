import { readFileSync } from 'node:fs';
import type { OpInput } from '@autologger/contract';
import type { Actor } from '@nrvo/kernel-pg';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db, schema } from '../db/client.ts';
import {
  asAgent,
  call,
  failsWith,
  makeUser,
  resetDb,
  seedTranscript,
  setupDb,
  studio,
  turnsOf,
} from './harness.ts';

beforeAll(setupDb);
beforeEach(resetDb);

/** n one-line turns, 10 s apart; returns their refs. */
async function seed(sessionId: string, n: number) {
  return seedTranscript(
    sessionId,
    Array.from({ length: n }, (_, i) => ({
      startSec: i * 10,
      endSec: i * 10 + 9,
      speaker: 'Speaker 1',
      text: `line ${i}`,
    })),
  );
}

const speakers = async (sessionId: string) => (await turnsOf(sessionId)).map((r) => r.speaker);
const textAt = async (sessionId: string, i = 0) => (await turnsOf(sessionId))[i]!.text;

/** A bulk call: one speaker edit per turn (n changes in one group). */
const renameEach = (actor: Actor, sessionId: string, refs: string[]) =>
  call(actor, 'transcript.edit', {
    sessionId,
    edits: refs.map((at) => ({ at, speaker: 'Dana' })),
  });

describe('change groups', () => {
  it('folds a bulk call into one row and undoes (and redoes) it in one call', async () => {
    const { owner, session } = await studio();
    const agent = asAgent(owner);
    const refs = await seed(session.id, 4);
    await renameEach(agent, session.id, refs);

    const all = await call(owner, 'changes.list', { sessionId: session.id });
    expect(all).toHaveLength(4);
    expect(new Set(all.map((c) => c.groupId)).size).toBe(1);
    const [row] = await call(owner, 'changes.list', { sessionId: session.id, grouped: true });
    expect(row).toMatchObject({ groupSize: 4, groupUndone: 0, revertedAt: null });

    // One entry undone on its own is skipped; the group undo takes the rest.
    await call(owner, 'changes.revert', { changeId: all[0]!.id });
    const undo = await call(owner, 'changes.revertGroup', { groupId: row!.groupId! });
    expect(undo.reverted).toBe(3);
    expect(await speakers(session.id)).toEqual(Array(4).fill('Speaker 1'));
    await failsWith(call(owner, 'changes.revertGroup', { groupId: row!.groupId! }), 'conflict');

    const folded = await call(owner, 'changes.list', { sessionId: session.id, grouped: true });
    expect(folded.map((c) => [c.groupSize ?? 1, c.revertedAt !== null])).toEqual([
      [3, false], // the group undo
      [1, false], // the single undo
      [4, true], // the rename, fully undone
    ]);

    // Undoing the undo group redoes those three edits.
    await call(owner, 'changes.revertGroup', { groupId: undo.groupId });
    expect((await speakers(session.id)).filter((s) => s === 'Dana')).toHaveLength(3);
  });

  it('fails as a whole when an item changed later, and for users without access', async () => {
    const { owner, session } = await studio();
    const refs = await seed(session.id, 3);
    await renameEach(asAgent(owner), session.id, refs);
    const [rename] = await call(owner, 'changes.list', { sessionId: session.id });
    const groupId = rename!.groupId!;
    await call(owner, 'transcript.edit', {
      sessionId: session.id,
      edits: [{ at: refs[0]!, text: 'edited later' }],
    });

    await failsWith(call(owner, 'changes.revertGroup', { groupId }), 'conflict');
    expect(await speakers(session.id)).toEqual(['Dana', 'Dana', 'Dana']);

    const outsider = await makeUser('outsider@example.com');
    await failsWith(call(outsider, 'changes.revertGroup', { groupId }), 'not_found');
    // Folding needs a scope, so it never windows over the whole log.
    await failsWith(call(owner, 'changes.list', { grouped: true }), 'bad_request');
  });

  it('backfills one group per op call for changes recorded before groups', async () => {
    const { owner, session } = await studio();
    const agent = asAgent(owner);
    const events = [
      { category: 'Note', message: 'a', atSec: 1 },
      { category: 'Note', message: 'b', atSec: 2 },
    ];
    await call(agent, 'events.createMany', { sessionId: session.id, events });
    const [kept] = await call(agent, 'events.createMany', {
      sessionId: session.id,
      events,
      compact: false,
    });
    const keptGroup = (await call(owner, 'changes.list', { sessionId: session.id }))[0]!.groupId;
    // Make the older call look pre-#60: no group id, one `at` (the transaction's now()).
    const old = (await call(owner, 'changes.list', { sessionId: session.id })).slice(2);
    for (const c of old)
      await db
        .update(schema.changes)
        .set({ groupId: null, at: new Date(old[1]!.at) })
        .where(eq(schema.changes.id, c.id));

    const migration = new URL('../../drizzle/0007_backfill_change_groups.sql', import.meta.url);
    await db.execute(sql.raw(readFileSync(migration, 'utf8')));

    const rows = await call(owner, 'changes.list', { sessionId: session.id, grouped: true });
    expect(rows.map((r) => r.groupSize)).toEqual([2, 2]);
    expect(rows[0]!.groupId).toBe(keptGroup);
    expect(
      (await call(owner, 'changes.revertGroup', { groupId: rows[1]!.groupId! })).reverted,
    ).toBe(2);
    const left = await db
      .select({ id: schema.events.id })
      .from(schema.events)
      .where(eq(schema.events.sessionId, session.id));
    expect(left.map((e) => e.id)).toContain(kept!.id);
    expect(left).toHaveLength(2);
  });

  it('ignores a later change that was undone again (but not a redo)', async () => {
    const { owner, session } = await studio();
    const refs = await seed(session.id, 2);
    const text = () => textAt(session.id);
    const edit = async (t: string) => {
      await call(owner, 'transcript.edit', {
        sessionId: session.id,
        edits: [{ at: refs[0]!, text: t, force: true }],
      });
      return (await call(owner, 'changes.list', { sessionId: session.id }))[0]!;
    };

    // edit → second edit → undo second → undo first.
    const first = await edit('first edit');
    const second = await edit('second edit');
    await call(owner, 'changes.revert', { changeId: second.id });
    await call(owner, 'changes.revert', { changeId: first.id });
    expect(await text()).toBe('line 0');

    // A redo re-applies the later change, so it still blocks.
    const third = await edit('third edit');
    const fourth = await edit('fourth edit');
    const undo = await call(owner, 'changes.revert', { changeId: fourth.id });
    await call(owner, 'changes.revert', { changeId: undo.id });
    await failsWith(call(owner, 'changes.revert', { changeId: third.id }), 'conflict');
    expect(await text()).toBe('fourth edit');

    // Group variant: rename → edit one turn → undo the edit → undo the rename.
    await renameEach(asAgent(owner), session.id, refs);
    const [rename] = await call(owner, 'changes.list', { sessionId: session.id, grouped: true });
    const later = await edit('edited after the rename');
    await call(owner, 'changes.revert', { changeId: later.id });
    expect((await call(owner, 'changes.revertGroup', { groupId: rename!.groupId! })).reverted).toBe(
      2,
    );
    expect(await speakers(session.id)).toEqual(['Speaker 1', 'Speaker 1']);
  });

  it('ignores a later change whose redo was undone again', async () => {
    const { owner, session } = await studio();
    const refs = await seed(session.id, 2);
    const text = () => textAt(session.id);
    const edit = async (t: string) => {
      await call(owner, 'transcript.edit', {
        sessionId: session.id,
        edits: [{ at: refs[0]!, text: t, force: true }],
      });
      return (await call(owner, 'changes.list', { sessionId: session.id }))[0]!;
    };

    // edit A → edit B → undo B → redo B: B is applied again, so A stays blocked.
    const a = await edit('edit A');
    const b = await edit('edit B');
    const undo = await call(owner, 'changes.revert', { changeId: b.id });
    const redo = await call(owner, 'changes.revert', { changeId: undo.id });
    await failsWith(call(owner, 'changes.revert', { changeId: a.id }), 'conflict');
    // … → undo the redo: the item is back at A's after, so A can be undone.
    await call(owner, 'changes.revert', { changeId: redo.id });
    await call(owner, 'changes.revert', { changeId: a.id });
    expect(await text()).toBe('line 0');

    // Group variant: rename → edit → undo → redo → (blocked) → undo the redo → undo the rename.
    await renameEach(asAgent(owner), session.id, refs);
    const [rename] = await call(owner, 'changes.list', { sessionId: session.id, grouped: true });
    const later = await edit('edited after the rename');
    const undoLater = await call(owner, 'changes.revert', { changeId: later.id });
    const redoLater = await call(owner, 'changes.revert', { changeId: undoLater.id });
    await failsWith(call(owner, 'changes.revertGroup', { groupId: rename!.groupId! }), 'conflict');
    await call(owner, 'changes.revert', { changeId: redoLater.id });
    expect((await call(owner, 'changes.revertGroup', { groupId: rename!.groupId! })).reverted).toBe(
      2,
    );
    expect(await speakers(session.id)).toEqual(['Speaker 1', 'Speaker 1']);
  });

  it('undoes an item changed twice in one group back to its first state', async () => {
    const { owner, session } = await studio();
    const [ref] = await seed(session.id, 1);
    const edit = (text: string) =>
      call(owner, 'transcript.edit', { sessionId: session.id, edits: [{ at: ref!, text }] });
    await edit('first edit');
    await edit('second edit');
    // Join the two calls into one group to stand in for one call writing the words twice.
    const log = await call(owner, 'changes.list', { sessionId: session.id });
    await db
      .update(schema.changes)
      .set({ groupId: log[1]!.groupId })
      .where(eq(schema.changes.id, log[0]!.id));

    expect((await call(owner, 'changes.revertGroup', { groupId: log[1]!.groupId! })).reverted).toBe(
      2,
    );
    expect(await textAt(session.id)).toBe('line 0');
  });

  it('undoes a show-level (category) group', async () => {
    const { owner, show } = await studio();
    const agent = asAgent(owner);
    const before = await call(owner, 'categories.list', { showId: show.id });
    await call(agent, 'categories.save', {
      showId: show.id,
      categories: [
        { id: before[0]!.id, name: 'Chapter', color: '#3B82F6' },
        { name: 'Proof', color: '#22c55e' },
      ],
    });
    const [row] = await call(owner, 'changes.list', { showId: show.id, grouped: true });
    expect(row!.groupSize).toBeGreaterThan(1);
    await call(owner, 'changes.revertGroup', { groupId: row!.groupId! });
    expect((await call(owner, 'categories.list', { showId: show.id })).map((c) => c.name)).toEqual(
      before.map((c) => c.name),
    );
  });

  it('needs write access to every session in the group', async () => {
    const mine = await studio();
    const theirs = await studio();
    const mineRefs = await seed(mine.session.id, 2);
    const theirRefs = await seed(theirs.session.id, 2);
    await renameEach(mine.owner, mine.session.id, mineRefs);
    await renameEach(theirs.owner, theirs.session.id, theirRefs);
    // A group that reaches a session the caller cannot write.
    const [own] = await call(mine.owner, 'changes.list', { sessionId: mine.session.id });
    await db
      .update(schema.changes)
      .set({ groupId: own!.groupId })
      .where(eq(schema.changes.sessionId, theirs.session.id));

    const [row] = await call(mine.owner, 'changes.list', {
      sessionId: mine.session.id,
      grouped: true,
    });
    expect(row).toMatchObject({ groupSize: 2, groupTotal: 4 });
    await failsWith(
      call(mine.owner, 'changes.revertGroup', { groupId: own!.groupId! }),
      'not_found',
    );
    expect(await speakers(mine.session.id)).toEqual(['Dana', 'Dana']);
    expect(await speakers(theirs.session.id)).toEqual(['Dana', 'Dana']);
  });
});

describe('show change log', () => {
  it('lists show-level changes by kind and undoes a wiki delete from there', async () => {
    const { owner, show, session } = await studio();
    const agent = asAgent(owner);
    await call(agent, 'events.create', { sessionId: session.id, category: 'Note', message: 'hi' });
    const dana = { showId: show.id, kind: 'person', title: 'Dana' } as const;
    const page = await call(agent, 'wiki.upsert', { ...dana, bodyMd: 'Host.' });
    await call(agent, 'wiki.upsert', { ...dana, bodyMd: 'Host of the show.' });
    await call(owner, 'wiki.delete', { pageId: page.id });
    await call(owner, 'categories.save', { showId: show.id, categories: [] });

    const list = (input: Partial<OpInput<'changes.list'>>) =>
      call(owner, 'changes.list', { showId: show.id, grouped: true, ...input });
    expect((await list({})).map((c) => c.entity)).toContain('event');
    const showLevel = await list({ sessionId: null });
    expect(showLevel.every((c) => c.sessionId === null)).toBe(true);
    expect(new Set(showLevel.map((c) => c.entity))).toEqual(new Set(['wiki_page', 'category']));
    const wiki = await list({ sessionId: null, entity: 'wiki_page' });
    expect(wiki.map((c) => c.kind)).toEqual(['delete', 'update', 'create']);
    expect(await list({ entity: 'wiki_page', via: 'mcp' })).toHaveLength(2);

    const outsider = await makeUser('outsider@example.com');
    await failsWith(
      call(outsider, 'changes.list', { showId: show.id, sessionId: null }),
      'not_found',
    );
    await failsWith(
      call(outsider, 'changes.revertGroup', { groupId: wiki[0]!.groupId! }),
      'not_found',
    );

    await call(owner, 'changes.revertGroup', { groupId: wiki[0]!.groupId! });
    expect(
      (await call(owner, 'wiki.revisions', { pageId: page.id })).map((r) => r.revision),
    ).toEqual([2, 1]);
  });
});

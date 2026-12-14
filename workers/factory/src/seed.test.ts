// The dev seed: one team, a claimed installation, a card per lane, a held message; a second run
// adds nothing.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, sqlClient } from './db.ts';
import { cards, leads, messages } from './schema.ts';
import { SEED_CARDS, seed } from './seed.ts';
import { call, resetDb, signUp } from './test/helpers.ts';

beforeAll(resetDb);
afterAll(() => sqlClient.end());

describe('seed', () => {
  it('fills the board once, however often it runs', async () => {
    const first = await seed('seed@example.com');
    const second = await seed('seed@example.com');
    expect(second).toEqual(first);

    const rows = await db.select().from(cards);
    expect(rows.map((c) => c.lane).sort()).toEqual(SEED_CARDS.map((c) => c.lane).sort());
    expect(await db.select().from(leads)).toHaveLength(2);
    const held = await db.select().from(messages);
    expect(held.map((m) => m.state)).toEqual(['held']);

    const actor = await signUp('seed@example.com');
    const board = await call(actor, 'cards.list', { teamId: first.teamId });
    expect(JSON.stringify(board)).toContain('Export boards as CSV');
  });
});

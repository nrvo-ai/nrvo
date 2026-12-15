// Test-only ops, registered once per isolate: one homed in the account object, the others in a
// team object ({ kind: 'team', id }).

import { type Ctx, defineOp, type ObjectRef, useOpInputs } from '@nrvo/kernel';
import { count } from 'drizzle-orm';
import { z } from 'zod';
import { enqueue } from '../src/outbox.ts';
import { users } from '../src/schema.ts';
import { registerTokenOps, tokenOpInputs } from '../src/tokenOps.ts';

import { notes } from './notes.schema.ts';

export { notes };

const team = z.string().min(1);
export const inputs = {
  'account.userCount': z.object({}),
  'notes.add': z.object({ team, id: z.string(), body: z.string() }),
  'notes.boom': z.object({ team }),
  'notes.internal': z.object({ team, id: z.string() }),
  'notes.send': z.object({ team, id: z.string(), fail: z.boolean().default(false) }),
  ...tokenOpInputs,
};
useOpInputs(inputs);

registerTokenOps({
  list: 'Your tokens.',
  create: 'Create a token.',
  revoke: 'Revoke a token.',
});

const home = (i: unknown): ObjectRef => ({ kind: 'team', id: (i as { team: string }).team });

defineOp({
  name: 'account.userCount',
  description: 'Count the accounts (runs in the account object).',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx: Ctx) {
    const [row] = await ctx.db.select({ n: count() }).from(users);
    return { users: row!.n, role: ctx.role };
  },
});

defineOp({
  name: 'notes.add',
  description: 'Add a note to a team.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home,
  async run(ctx: Ctx, input: z.output<(typeof inputs)['notes.add']>) {
    await ctx.db.insert(notes).values({ id: input.id, body: input.body });
    await ctx.record({
      entity: 'note',
      entityId: input.id,
      kind: 'create',
      summary: `Added ${input.id}`,
      showId: null,
      teamId: input.team,
      after: { id: input.id, body: input.body },
    });
    return { id: input.id, role: ctx.role };
  },
});

defineOp({
  name: 'notes.boom',
  description: 'Fail with an unexpected error.',
  kind: 'write',
  surfaces: ['web'],
  home,
  async run() {
    throw new Error('secret detail');
  },
});

// Server-side only: no client surface reaches it.
defineOp({
  name: 'notes.internal',
  description: 'An internal op.',
  kind: 'read',
  surfaces: ['internal'],
  home,
  async run(ctx, input) {
    return { id: (input as { id: string }).id, role: ctx.role };
  },
});

// Sends a message through the outbox (to the account object); with `fail`, throws after enqueuing.
defineOp({
  name: 'notes.send',
  description: 'Send a note to the account through the outbox.',
  kind: 'write',
  surfaces: ['web'],
  home,
  async run(ctx, input) {
    const { id, fail } = input as { id: string; fail: boolean };
    await enqueue(ctx.db, { kind: 'note.sent', payload: { id } });
    if (fail) throw new Error('failed after enqueue');
    return { id };
  },
});

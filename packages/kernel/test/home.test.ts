import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { homeOfId, newScopedId } from '../src/home.ts';
import { type Actor, opHome } from '../src/op.ts';
import './ops.ts';

const ann: Actor = {
  user: { id: 'ann', email: 'ann@x', name: 'ann', isSuperadmin: false, status: 'active' },
  via: 'web',
  clientName: null,
  tokenId: null,
  device: null,
};

describe('scoped ids', () => {
  it('names the home and parses back', () => {
    const id = newScopedId('card', { kind: 'team', id: 'team_abc' });
    expect(id).toMatch(/^card_team\.team_abc\.[0-9a-hjkmnp-tv-z]{14}$/);
    expect(homeOfId(id)).toEqual({ kind: 'team', id: 'team_abc' });
    expect(newScopedId('card', { kind: 'team', id: 'team_abc' })).not.toBe(id);
  });

  it('is null for unscoped or malformed ids', () => {
    for (const id of [
      'card_xyz',
      'card',
      '',
      '_team.a.b',
      'card_team.a',
      'card_team.a.b.c',
      'card_team..b',
      'card_.a.b',
      'team.a.b',
    ])
      expect(homeOfId(id), id).toBeNull();
  });

  it('refuses a home with "." in its kind or id', () => {
    expect(() => newScopedId('card', { kind: 'te.am', id: 'a' })).toThrow();
    expect(() => newScopedId('card', { kind: 'team', id: 'a.b' })).toThrow();
    expect(() => newScopedId('card', { kind: '', id: 'a' })).toThrow();
  });
});

describe('opHome', () => {
  it('parses the input and applies the op home', () => {
    expect(opHome('items.list' as never, { space: 's1' })).toEqual({ kind: 'space', id: 's1' });
    expect(opHome('items.add' as never, { space: 's1', id: 'a', title: 'x' })).toEqual({
      kind: 'space',
      id: 's1',
    });
    expect(opHome('me.get' as never, {})).toBeNull();
  });

  it('throws what executeOp would for bad input or an unknown op', () => {
    expect(() => opHome('items.list' as never, {})).toThrow();
    expect(() => opHome('nope' as never, {})).toThrow(/Unknown op/);
  });

  it('answers not_found when home cannot place the input', () => {
    expect(() => opHome('bad.home' as never, { space: 's' })).toThrow(
      expect.objectContaining({ code: 'not_found', message: 'Not found.' }),
    );
    expect(() => opHome('items.byId' as never, { itemId: 'plain' })).not.toThrow();
  });
});

describe('scoped id of another team', () => {
  it('is not found, never the other object data', async () => {
    const teamA = { kind: 'space', id: `ta-${Math.random().toString(36).slice(2)}` };
    const teamB = { kind: 'space', id: `tb-${Math.random().toString(36).slice(2)}` };
    const objA = env.TEST.get(env.TEST.idFromName(teamA.id));
    const objB = env.TEST.get(env.TEST.idFromName(teamB.id));
    const itemId = newScopedId('item', teamA);
    await runInDurableObject(objA, (o) =>
      o.run(teamA, 'items.add', { space: teamA.id, id: itemId, name: 'secret' }, ann),
    );
    // The home of `items.byId` is the id's own, so the router sends it to A ...
    expect(opHome('items.byId' as never, { itemId })).toEqual(teamA);
    expect(
      await runInDurableObject(objA, (o) => o.run(teamA, 'items.byId', { itemId }, ann)),
    ).toEqual({ id: itemId, name: 'secret' });
    // ... and run in B's object (a mis-routed or hand-edited id) it is not found.
    await expect(
      runInDurableObject(objB, (o) => o.run(teamB, 'items.byId', { itemId }, ann)),
    ).rejects.toMatchObject({ code: 'not_found', message: 'Not found.' });
    // An id edited to name B's team is homed in B, where that row does not exist.
    const edited = itemId.replace(`space.${teamA.id}.`, `space.${teamB.id}.`);
    expect(
      await runInDurableObject(objB, (o) => o.run(teamB, 'items.byId', { itemId: edited }, ann)),
    ).toBeNull();
    // An unscoped id has no home, so no team object runs it.
    await expect(
      runInDurableObject(objB, (o) => o.run(teamB, 'items.byId', { itemId: 'plain' }, ann)),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

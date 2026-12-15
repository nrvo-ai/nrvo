// The outbox: a scoped object's message to another object is written in the op's transaction
// and delivered after it commits, in order, retried with backoff until it lands.

import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import type { Actor } from '@nrvo/kernel';
import { describe, expect, it } from 'vitest';
import { AppError, objectName, outbox, routeOp, teamMembers, teams } from '../src/index.ts';
import { account, devLogin } from './helpers.ts';
import { routerEnv } from './worker.ts';

async function owner(email: string, teamId: string): Promise<Actor> {
  await devLogin('root@x.test');
  const actor = (await account().resolveActor([['cookie', await devLogin(email)]]))!;
  await runInDurableObject(account(), async (obj) => {
    await obj.db.insert(teams).values({ id: teamId, name: teamId, createdAt: new Date() });
    await obj.db
      .insert(teamMembers)
      .values({ teamId, userId: actor.user.id, role: 'owner', joinedAt: new Date() });
  });
  return actor;
}

const send = (actor: Actor, team: string, id: string, fail = false) =>
  routeOp(routerEnv(env), 'notes.send' as never, { team, id, fail } as never, actor, 'web');

const teamStub = (id: string) =>
  env.TEAM.get(env.TEAM.idFromName(objectName({ kind: 'team', id })));

const rows = (team: string) =>
  runInDurableObject(teamStub(team), (obj) => obj.db.select().from(outbox));

describe('outbox', () => {
  it('delivers after commit', async () => {
    const ann = await owner('ob-ann@x.test', 'ob1');
    await send(ann, 'ob1', 'n1');
    expect(await account().received()).toEqual([{ kind: 'note.sent', payload: { id: 'n1' } }]);
    expect(await rows('ob1')).toEqual([]);
  });

  it('nothing is sent when the op fails', async () => {
    const ann = await owner('ob-bo@x.test', 'ob2');
    await expect(send(ann, 'ob2', 'n1', true)).rejects.toBeInstanceOf(AppError);
    expect(await account().received()).toEqual([]);
    expect(await rows('ob2')).toEqual([]);
  });

  it('retries until delivered', async () => {
    const ann = await owner('ob-cy@x.test', 'ob3');
    await account().setFailing(true);
    await send(ann, 'ob3', 'n1');
    // A second op tries the due message again; it fails again and backs off.
    await runInDurableObject(teamStub('ob3'), async (obj) => {
      await obj.db.update(outbox).set({ nextAt: 0 });
    });
    await send(ann, 'ob3', 'n2');
    const [first, second] = await rows('ob3');
    expect(first!.attempts).toBe(2);
    expect(second!.attempts).toBe(0);
    expect(first!.nextAt).toBeGreaterThan(Date.now());
    expect(await runInDurableObject(teamStub('ob3'), (_o, state) => state.storage.getAlarm())).toBe(
      first!.nextAt,
    );
    expect(await account().received()).toEqual([]);

    await account().setFailing(false);
    // The backoff has passed when the alarm fires.
    await runInDurableObject(teamStub('ob3'), async (obj) => {
      await obj.db.update(outbox).set({ nextAt: 0 });
    });
    expect(await runDurableObjectAlarm(teamStub('ob3'))).toBe(true);
    expect(await account().received()).toEqual([
      { kind: 'note.sent', payload: { id: 'n1' } },
      { kind: 'note.sent', payload: { id: 'n2' } },
    ]);
    expect(await rows('ob3')).toEqual([]);
  });

  it('a committed message has an alarm before its delivery ends', async () => {
    const ann = await owner('ob-eve@x.test', 'ob5');
    await account().hold();
    const sent = send(ann, 'ob5', 'n1');
    // The op has committed and its delivery is in flight: if the object died now, the alarm
    // would still deliver the message.
    let alarm: number | null = null;
    for (let i = 0; i < 50 && alarm === null; i++) {
      await new Promise((r) => setTimeout(r, 10));
      alarm = await runInDurableObject(teamStub('ob5'), (_o, state) => state.storage.getAlarm());
    }
    expect(alarm).not.toBeNull();
    await account().release();
    await sent;
    expect(await account().received()).toEqual([{ kind: 'note.sent', payload: { id: 'n1' } }]);
    // Delivered: nothing left to wake for.
    expect(
      await runInDurableObject(teamStub('ob5'), (_o, state) => state.storage.getAlarm()),
    ).toBeNull();
  });

  it('an op arriving during a delivery answers without waiting for it; the delivery sends its messages too', async () => {
    // Two objects that deliver to each other (a team object to a space, the space back to the
    // team index) would wait on each other's delivery for ever if a call waited for the running one.
    const ann = await owner('ob-fay@x.test', 'ob9');
    await account().hold();
    const first = send(ann, 'ob9', 'n1');
    let alarm: number | null = null;
    for (let i = 0; i < 50 && alarm === null; i++) {
      await new Promise((r) => setTimeout(r, 10));
      alarm = await runInDurableObject(teamStub('ob9'), (_o, state) => state.storage.getAlarm());
    }
    const second = await Promise.race([
      send(ann, 'ob9', 'n2'),
      new Promise((r) => setTimeout(() => r('waited'), 1000)),
    ]);
    expect(second).toEqual({ id: 'n2' });
    await account().release();
    await first;
    const got: { payload: { id: string } }[] = await account().received();
    expect(got.map((m) => m.payload.id)).toEqual(['n1', 'n2']);
    expect(await rows('ob9')).toEqual([]);
  });

  it('keeps order', async () => {
    const ann = await owner('ob-dee@x.test', 'ob4');
    await send(ann, 'ob4', 'a');
    await send(ann, 'ob4', 'b');
    const got: { payload: { id: string } }[] = await account().received();
    expect(got.map((m) => m.payload.id)).toEqual(['a', 'b']);
  });

  it("an object's own deadline survives the outbox's drain", async () => {
    const ann = await owner('ob-own@x.test', 'ob6');
    await send(ann, 'ob6', 'n0'); // the object knows its ref
    const at = Date.now() + 3_600_000;
    await teamStub('ob6').setOwnAlarm(at);
    await send(ann, 'ob6', 'n1'); // delivered at once: the outbox is empty again
    expect(await rows('ob6')).toEqual([]);
    expect(await runInDurableObject(teamStub('ob6'), (_o, state) => state.storage.getAlarm())).toBe(
      at,
    );
  });

  it("the alarm runs the object's own work, then arms the next deadline", async () => {
    const ann = await owner('ob-own2@x.test', 'ob7');
    await send(ann, 'ob7', 'n0');
    await teamStub('ob7').setOwnAlarm(Date.now() + 60_000);
    await send(ann, 'ob7', 'n1');
    expect(await runDurableObjectAlarm(teamStub('ob7'))).toBe(true);
    expect(await teamStub('ob7').ownAlarms()).toBe(1);
    // Its work cleared the deadline and the outbox is empty: no alarm is left.
    expect(await runInDurableObject(teamStub('ob7'), (_o, state) => state.storage.getAlarm())).toBe(
      null,
    );
  });

  it("a far own deadline does not delay the outbox's crash guard", async () => {
    const ann = await owner('ob-own3@x.test', 'ob8');
    await send(ann, 'ob8', 'n0');
    await teamStub('ob8').setOwnAlarm(Date.now() + 3_600_000);
    await send(ann, 'ob8', 'n1'); // arms the own deadline (the outbox is empty)
    await account().hold();
    const sent = send(ann, 'ob8', 'n2');
    // Committed, delivery in flight: were the object to die now, the alarm must come within 30 s.
    let alarm: number | null = null;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 10));
      alarm = await runInDurableObject(teamStub('ob8'), (_o, state) => state.storage.getAlarm());
      if (alarm !== null && alarm <= Date.now() + 30_000) break;
    }
    expect(alarm!).toBeLessThanOrEqual(Date.now() + 30_000);
    await account().release();
    await sent;
  });
});

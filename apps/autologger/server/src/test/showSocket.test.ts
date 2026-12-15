import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ShowServerMessage } from '@autologger/contract';
import { attachWebSockets } from '@nrvo/host-node/ws';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { changeMessage, publish } from '../core/bus.ts';
import { createAuthSession, sessionCookie } from '../http/auth.ts';
import { EVENT_HINT_MS } from '../ws/show.ts';
import { call, makeUser, resetDb, setupDb, studio } from './harness.ts';

let server: Server;
let base: string;

beforeAll(async () => {
  await setupDb();
  server = createServer();
  attachWebSockets(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(resetDb);

/** Opens /ws/show/:id as the user; resolves once the socket answers (hello or HTTP status). */
async function connect(userId: string, showId: string) {
  const cookie = `${sessionCookie()}=${await createAuthSession(userId)}`;
  const ws = new WebSocket(`${base}/ws/show/${showId}`, { headers: { cookie } });
  const got: ShowServerMessage[] = [];
  const waiters: (() => void)[] = [];
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  ws.on('message', (raw) => {
    got.push(JSON.parse(String(raw)) as ShowServerMessage);
    for (const w of waiters.splice(0)) w();
  });
  const status = await new Promise<number>((resolve) => {
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    waiters.push(() => resolve(101));
  });
  /** Waits for a message matching `pred` (or fails after 2 s). */
  const next = (pred: (m: ShowServerMessage) => boolean) =>
    new Promise<ShowServerMessage>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout; got ${JSON.stringify(got)}`)), 2000);
      const check = () => {
        const i = got.findIndex(pred);
        if (i === -1) return void waiters.push(check);
        clearTimeout(t);
        resolve(got.splice(0, i + 1).pop()!);
      };
      check();
    });
  return { ws, status, got, next, closed };
}

describe('/ws/show/:id', () => {
  it("pushes the show's job and session-list changes, and only to readers", async () => {
    const { owner, team, show, session } = await studio();
    const other = await call(owner, 'shows.create', { teamId: team.id, name: 'Other' });
    const elsewhere = await call(owner, 'sessions.create', { showId: other.id });

    const outsider = await makeUser('outsider@example.com');
    const denied = await connect(outsider.user.id, show.id);
    expect(denied.status).toBe(404);

    const live = await connect(owner.user.id, show.id);
    expect(live.status).toBe(101);
    expect(live.got.shift()).toMatchObject({ type: 'hello', showId: show.id });

    // As the worker publishes them: on the session topic only. Another show's job is not sent.
    const job = { id: 'job_x', status: 'running', progress: 'Downloading' };
    publish(`scope:session:${elsewhere.id}`, changeMessage('job', 'upsert', 'job_other', job));
    publish(`scope:session:${session.id}`, changeMessage('job', 'upsert', job.id, job));
    const pushed = await live.next((m) => m.type === 'change');
    expect(pushed).toEqual({ type: 'change', entity: 'job', op: 'upsert', id: 'job_x', data: job });
    // Show-level (compile) jobs: on the show topic; another show's are not sent.
    const compile = { id: 'job_c', status: 'queued', compilationId: 'cmp_x' };
    publish(`scope:show:${other.id}`, changeMessage('job', 'upsert', 'job_c_other', compile));
    publish(`scope:show:${show.id}`, changeMessage('job', 'upsert', compile.id, compile));
    expect(await live.next((m) => m.type === 'change' && m.id !== 'job_x')).toEqual({
      type: 'change',
      entity: 'job',
      op: 'upsert',
      id: 'job_c',
      data: compile,
    });

    // Sessions created (e.g. by an agent) and deleted elsewhere.
    const created = await call(owner, 'sessions.create', { showId: show.id });
    await live.next((m) => m.type === 'invalidate' && m.entity === 'session');
    await call(owner, 'sessions.delete', { sessionId: created.id });
    await live.next((m) => m.type === 'invalidate' && m.entity === 'session');
    // Its jobs were deleted with it.
    await live.next((m) => m.type === 'invalidate' && m.entity === 'job');
    expect(live.got.some((m) => m.type === 'change')).toBe(false);

    await call(owner, 'shows.delete', { showId: show.id });
    await live.next((m) => m.type === 'closed' && m.reason === 'deleted');
    live.ws.close();
  });

  it("throttles event changes of the show's sessions into session-list hints", async () => {
    const { owner, show, session } = await studio();
    const live = await connect(owner.user.id, show.id);
    expect(live.got.shift()).toMatchObject({ type: 'hello' });

    // A burst of logged events: one hint at once, one trailing hint after the window.
    const event = { id: 'evt_x' };
    for (let i = 0; i < 5; i++)
      publish(`scope:session:${session.id}`, changeMessage('event', 'upsert', `evt_${i}`, event));
    await live.next((m) => m.type === 'invalidate' && m.entity === 'session');
    await new Promise((r) => setTimeout(r, EVENT_HINT_MS - 500));
    expect(live.got).toEqual([]);
    await new Promise((r) => setTimeout(r, 1000));
    expect(live.got).toEqual([{ type: 'invalidate', entity: 'session' }]);
    live.ws.close();
  }, 10_000);

  it('hints at new change-log entries of the show, not of other shows', async () => {
    const { owner, team, show } = await studio();
    const other = await call(owner, 'shows.create', { teamId: team.id, name: 'Other' });
    const live = await connect(owner.user.id, show.id);
    expect(live.got.shift()).toMatchObject({ type: 'hello' });

    const page = { kind: 'person', title: 'Dana', bodyMd: 'Host.' } as const;
    await call(owner, 'wiki.upsert', { showId: other.id, ...page });
    await new Promise((r) => setTimeout(r, 200));
    expect(live.got).toEqual([]);
    // A show-level change (no session) arrives on the show topic.
    await call(owner, 'wiki.upsert', { showId: show.id, ...page });
    await live.next((m) => m.type === 'invalidate' && m.entity === 'change');
    live.ws.close();
  });

  it('hints when a Companion device of the show connects or disconnects', async () => {
    const { owner, show } = await studio();
    const live = await connect(owner.user.id, show.id);
    expect(live.got.shift()).toMatchObject({ type: 'hello' });
    const { device, token } = await call(owner, 'companion.create', { showId: show.id, name: 'A' });
    await live.next((m) => m.type === 'invalidate' && m.entity === 'device');

    const deck = new WebSocket(`${base}/ws/companion`, {
      headers: { authorization: `Bearer ${token}` },
    });
    await live.next((m) => m.type === 'invalidate' && m.entity === 'device');
    let [listed] = await call(owner, 'companion.list', { showId: show.id });
    expect(listed).toMatchObject({ id: device.id, online: true });
    expect(listed!.lastSeenAt).not.toBeNull();

    deck.close();
    await live.next((m) => m.type === 'invalidate' && m.entity === 'device');
    [listed] = await call(owner, 'companion.list', { showId: show.id });
    expect(listed).toMatchObject({ id: device.id, online: false });
    live.ws.close();
  });

  it('closes with 4403 when the reader loses access to the show', async () => {
    const { owner, team, show } = await studio();
    const member = await makeUser('member@example.com');
    await call(owner, 'teams.invite', { teamId: team.id, email: 'member@example.com' });
    const grant = { teamId: team.id, userId: member.user.id, showId: show.id };
    await call(owner, 'teams.setGrant', { ...grant, access: 'read' });

    const live = await connect(member.user.id, show.id);
    expect(live.status).toBe(101);
    await call(owner, 'teams.setGrant', { ...grant, access: 'none' });
    await live.next((m) => m.type === 'closed' && m.reason === 'access_revoked');
    expect(await live.closed).toBe(4403);
  });
});

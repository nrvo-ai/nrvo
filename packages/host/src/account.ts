// The account object: one Durable Object per app (the singleton `idFromName('account')`) holding
// identity (users, sessions, teams, members, invites), OAuth clients and agent tokens, and the
// change log of the ops homed here (home null). It serves sign-in and OAuth over `fetch`, and the
// router calls it over RPC to resolve callers, read team roles and run account ops.

import { DurableObject } from 'cloudflare:workers';
import {
  type Actor,
  Bus,
  createOpQueue,
  type Db,
  executeOp,
  type OpName,
  type Surface,
  type TeamRole,
} from '@nrvo/kernel';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { Hono } from 'hono';
import { actorFromSessionToken, authRoutes, sessionTokenFromCookieHeader } from './auth.ts';
import { assertHostConfig, type HostConfig, type HostCtx } from './config.ts';
import { oauthRoutes } from './oauth.ts';
import { type AccountRpc, type OpOutcome, outcome } from './router.ts';
import { bearerFrom } from './rpc.ts';
import { teamMembers, teams, users } from './schema.ts';
import { actorFromBearer } from './tokens.ts';

export abstract class AccountObjectBase<E = unknown>
  extends DurableObject<E>
  implements AccountRpc
{
  /** This object's database (Drizzle over its SQLite storage). */
  readonly db: Db;
  readonly bus = new Bus();
  readonly queue = createOpQueue();
  #host: HostCtx | null = null;
  #routes: Hono | null = null;

  constructor(ctx: DurableObjectState, env: E) {
    super(ctx, env);
    this.db = drizzle(ctx.storage) as unknown as Db;
    void ctx.blockConcurrencyWhile(async () => {
      // After construction, so a subclass's migrate() can use its own fields.
      await Promise.resolve();
      await this.migrate();
    });
  }

  /** The app's host config (built from `this.env`); read once per object instance. */
  abstract hostConfig(): HostConfig;

  /**
   * Create every table of this object: the host's identity tables and the kernel's `changes`
   * (src/schema.ts of both packages, which the app's Drizzle config for this object includes)
   * and the app's own, by running the app's migration set (`migrateWithBaseline` for an app
   * whose objects predate generated host migrations, else drizzle's durable-sqlite `migrate`).
   * Runs before any request reaches the object; a throw fails the object's start.
   */
  abstract migrate(): void | Promise<void>;

  /**
   * Runs in the sign-up transaction after a new user row is inserted (e.g. a personal team).
   * A throw rolls the sign-up back. It runs inside the host transaction, which holds this
   * object's op queue: never call executeOp or `host.transaction` from it (both wait on that
   * queue: a deadlock); write through the `db` it is given.
   */
  async onUserCreated(_db: Db, _user: { id: string; email: string; name: string }): Promise<void> {}

  /**
   * The context sign-in, token and OAuth code runs against. Its `transaction` goes through the
   * op queue, so never use it from inside an op's `run` (already a transaction): use the
   * functions that take `db` there.
   */
  get host(): HostCtx {
    this.#host ??= {
      config: assertHostConfig(this.hostConfig()),
      db: this.db,
      transaction: (fn) => this.queue.run(() => this.ctx.storage.transaction(fn)),
      onUserCreated: (db, user) => this.onUserCreated(db, user),
    };
    return this.#host;
  }

  /** Sign-in, OAuth and the consent API (the Worker's ACCOUNT_PATHS), forwarded by the Worker. */
  override fetch(req: Request): Promise<Response> | Response {
    this.#routes ??= new Hono()
      .route('/', authRoutes(this.host))
      .route('/', oauthRoutes(this.host));
    return this.#routes.fetch(req);
  }

  /** The caller of a request with these headers: session cookie first, then a bearer token. */
  async resolveActor(headers: [string, string][]): Promise<Actor | null> {
    const h = new Headers(headers);
    const session = sessionTokenFromCookieHeader(this.host.config, h.get('cookie'));
    const actor = await actorFromSessionToken(this.db, session);
    if (actor) return actor;
    const bearer = bearerFrom(h.get('authorization'));
    return bearer ? actorFromBearer(this.db, bearer) : null;
  }

  /**
   * The user's role in the team; a superadmin who is not a member acts as 'admin' in a team that
   * exists. No role (null) in a team that does not exist.
   */
  async roleIn(userId: string, teamId: string): Promise<TeamRole | null> {
    const [row] = await this.db
      .select({ role: teamMembers.role })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
    if (row) return row.role;
    const [team] = await this.db.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId));
    if (!team) return null;
    const [user] = await this.db
      .select({ isSuperadmin: users.isSuperadmin, status: users.status })
      .from(users)
      .where(eq(users.id, userId));
    return user?.isSuperadmin && user.status === 'active' ? 'admin' : null;
  }

  /** Run an op homed in the account object (home null). */
  runOp(name: string, input: unknown, actor: Actor, surface: Surface): Promise<OpOutcome> {
    const { db, bus, queue } = this;
    const env = { db, storage: this.ctx.storage, bus, queue, self: null, role: null };
    return outcome(() => executeOp(env, name as OpName, input, actor, surface));
  }
}

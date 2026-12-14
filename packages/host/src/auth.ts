// Human sign-in: Google OAuth (or dev email login) → session cookie backed by the account
// object's `auth_sessions`. Everything here runs inside the account object, against its db.

import { type Actor, type Db, newId, newSecret, sha256 } from '@nrvo/kernel';
import { decodeIdToken, Google, generateCodeVerifier, generateState } from 'arctic';
import { and, count, eq, gt } from 'drizzle-orm';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { type HostConfig, type HostCtx, isLocalHost } from './config.ts';
import { authSessions, teamInvites, teamMembers, type UserRow, users } from './schema.ts';

/**
 * The host's cookie names, under the app's `cookiePrefix`, so two apps on one host name
 * (localhost in development) never read each other's cookies.
 */
export const hostCookie = (
  config: Pick<HostConfig, 'cookiePrefix'>,
  name: 'session' | 'oauth_state' | 'oauth_verifier' | 'return',
) => `${config.cookiePrefix}${name}`;
/** The session cookie's name (`<prefix>session`). */
export const sessionCookie = (config: Pick<HostConfig, 'cookiePrefix'>) =>
  hostCookie(config, 'session');
const SESSION_DAYS = 30;

const cookieOpts = (config: HostConfig, maxAgeSec: number) => ({
  httpOnly: true,
  secure: config.isProd || config.publicUrl.startsWith('https://'),
  sameSite: 'Lax' as const,
  path: '/',
  maxAge: maxAgeSec,
});

/** Only same-site relative paths are allowed as post-login destinations. */
export function safeReturn(path: string | undefined | null): string {
  return path?.startsWith('/') && !path.startsWith('//') ? path : '/';
}

/**
 * Create or update the user for a verified email and apply bootstrap rules:
 * the first account ever, and SUPERADMIN_EMAILS, become active superadmins; a pending team
 * invite approves the account and joins the team; everyone else gets `newUserStatus`.
 */
export function upsertUser(
  h: HostCtx,
  p: { email: string; name: string; pictureUrl?: string | null; googleSub?: string },
): Promise<UserRow> {
  const { config, db } = h;
  const email = p.email.trim().toLowerCase();
  const superadmin = config.superadminEmails.includes(email);
  return h.transaction(async () => {
    let [user] = await db.select().from(users).where(eq(users.email, email));
    if (!user) {
      const [{ n }] = (await db.select({ n: count() }).from(users)) as [{ n: number }];
      const boot = n === 0 || superadmin;
      [user] = await db
        .insert(users)
        .values({
          id: newId('usr'),
          email,
          name: p.name || email.split('@')[0]!,
          pictureUrl: p.pictureUrl ?? null,
          googleSub: p.googleSub ?? null,
          status: boot ? 'active' : config.newUserStatus,
          isSuperadmin: boot,
        })
        .returning();
      await h.onUserCreated(db, user!);
    } else {
      [user] = await db
        .update(users)
        .set({
          lastLoginAt: new Date(),
          ...(p.googleSub && !user.googleSub ? { googleSub: p.googleSub } : {}),
          ...(p.pictureUrl ? { pictureUrl: p.pictureUrl } : {}),
          ...(superadmin ? { isSuperadmin: true, status: 'active' as const } : {}),
        })
        .where(eq(users.id, user.id))
        .returning();
    }
    const invites = await db.select().from(teamInvites).where(eq(teamInvites.email, email));
    for (const inv of invites) {
      await db
        .insert(teamMembers)
        .values({ teamId: inv.teamId, userId: user!.id, role: inv.role })
        .onConflictDoNothing();
      await db
        .delete(teamInvites)
        .where(and(eq(teamInvites.teamId, inv.teamId), eq(teamInvites.email, email)));
    }
    if (invites.length && user!.status === 'pending') {
      [user] = await db
        .update(users)
        .set({ status: 'active' })
        .where(eq(users.id, user!.id))
        .returning();
    }
    return user!;
  });
}

export async function createAuthSession(
  db: Db,
  userId: string,
  userAgent?: string,
): Promise<string> {
  const token = newSecret('als');
  await db.insert(authSessions).values({
    idHash: sha256(token),
    userId,
    userAgent: userAgent?.slice(0, 300) ?? null,
    expiresAt: new Date(Date.now() + SESSION_DAYS * 86400_000),
  });
  return token;
}

/** The actor a user row signs in as on `via`. */
export const actorOf = (
  u: UserRow,
  via: Actor['via'],
  extra: Pick<Actor, 'clientName' | 'tokenId'> = { clientName: null, tokenId: null },
): Actor => ({
  user: {
    id: u.id,
    email: u.email,
    name: u.name || u.email,
    isSuperadmin: u.isSuperadmin,
    status: u.status,
  },
  via,
  ...extra,
  device: null,
});

/** Resolve a session cookie value to an actor (or null). */
export async function actorFromSessionToken(
  db: Db,
  token: string | undefined,
): Promise<Actor | null> {
  if (!token) return null;
  const [row] = await db
    .select({ user: users })
    .from(authSessions)
    .innerJoin(users, eq(users.id, authSessions.userId))
    .where(and(eq(authSessions.idHash, sha256(token)), gt(authSessions.expiresAt, new Date())));
  if (!row || row.user.status === 'disabled') return null;
  return actorOf(row.user, 'web');
}

/** Parse the session cookie from a raw Cookie header (undefined when absent or malformed). */
export function sessionTokenFromCookieHeader(
  config: Pick<HostConfig, 'cookiePrefix'>,
  header: string | undefined | null,
): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k !== sessionCookie(config)) continue;
    // A malformed value (bad percent-encoding) is no session: signed out.
    try {
      return decodeURIComponent(v.join('='));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** The sign-in routes (/auth/*), served by the account object. */
export function authRoutes(h: HostCtx): Hono {
  const { config, db } = h;
  const cookie = (name: Parameters<typeof hostCookie>[1]) => hostCookie(config, name);
  const google = config.google
    ? new Google(
        config.google.clientId,
        config.google.clientSecret,
        `${config.publicUrl}/auth/google/callback`,
      )
    : null;
  const app = new Hono();

  app.get('/auth/google/start', (c) => {
    if (!google) return c.text('Google sign-in is not configured on this server.', 503);
    const state = generateState();
    const verifier = generateCodeVerifier();
    const url = google.createAuthorizationURL(state, verifier, ['openid', 'email', 'profile']);
    url.searchParams.set('prompt', 'select_account');
    setCookie(c, cookie('oauth_state'), state, cookieOpts(config, 600));
    setCookie(c, cookie('oauth_verifier'), verifier, cookieOpts(config, 600));
    setCookie(c, cookie('return'), safeReturn(c.req.query('return')), cookieOpts(config, 600));
    return c.redirect(url.toString());
  });

  app.get('/auth/google/callback', async (c) => {
    if (!google) return c.text('Google sign-in is not configured on this server.', 503);
    const state = c.req.query('state');
    const code = c.req.query('code');
    const verifier = getCookie(c, cookie('oauth_verifier'));
    if (!state || !code || !verifier || state !== getCookie(c, cookie('oauth_state'))) {
      return c.redirect('/login?error=state');
    }
    try {
      const tokens = await google.validateAuthorizationCode(code, verifier);
      const claims = decodeIdToken(tokens.idToken()) as {
        sub: string;
        email?: string;
        email_verified?: boolean;
        name?: string;
        picture?: string;
      };
      if (!claims.email || claims.email_verified === false) return c.redirect('/login?error=email');
      const user = await upsertUser(h, {
        email: claims.email,
        name: claims.name ?? '',
        pictureUrl: claims.picture,
        googleSub: claims.sub,
      });
      if (user.status === 'disabled') return c.redirect('/login?error=disabled');
      const token = await createAuthSession(db, user.id, c.req.header('user-agent'));
      setCookie(c, sessionCookie(config), token, cookieOpts(config, SESSION_DAYS * 86400));
      const ret = safeReturn(getCookie(c, cookie('return')));
      for (const k of [cookie('oauth_state'), cookie('oauth_verifier'), cookie('return')])
        deleteCookie(c, k, { path: '/' });
      return c.redirect(ret);
    } catch (e) {
      console.error('google callback failed', e);
      return c.redirect('/login?error=google');
    }
  });

  app.post('/auth/dev-login', async (c) => {
    // Also refused when the request itself is not addressed to this machine.
    if (!config.devLogin || config.isProd || !isLocalHost(new URL(c.req.url).hostname))
      return c.json({ ok: false, error: { code: 'not_found', message: 'Not found.' } }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { email?: string; name?: string };
    if (!body.email || !/^[^@\s]+@[^@\s]+$/.test(body.email)) {
      return c.json(
        { ok: false, error: { code: 'bad_request', message: 'Enter an email address.' } },
        400,
      );
    }
    const user = await upsertUser(h, { email: body.email, name: body.name ?? '' });
    if (user.status === 'disabled')
      return c.json(
        { ok: false, error: { code: 'forbidden', message: 'This account is disabled.' } },
        403,
      );
    const token = await createAuthSession(db, user.id, c.req.header('user-agent'));
    setCookie(c, sessionCookie(config), token, cookieOpts(config, SESSION_DAYS * 86400));
    return c.json({ ok: true, data: { userId: user.id } });
  });

  app.post('/auth/logout', async (c) => {
    const token = getCookie(c, sessionCookie(config));
    if (token) await db.delete(authSessions).where(eq(authSessions.idHash, sha256(token)));
    deleteCookie(c, sessionCookie(config), { path: '/' });
    return c.json({ ok: true, data: null });
  });

  return app;
}

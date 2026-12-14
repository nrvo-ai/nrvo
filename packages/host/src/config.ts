// What an app tells the host: its public URL, sign-in options and naming. The app builds it from
// its Worker env and hands it to createWorkerApp and to its account object (hostConfig()); nothing
// here is module state.

import type { Db } from '@nrvo/kernel';
export interface HostConfig {
  /** The app's name as people see it in OAuth metadata and sign-in errors ("Factory"). */
  appName: string;
  /** Public origin, no trailing slash (OAuth issuer, redirect URIs, cookie `secure`). */
  publicUrl: string;
  isProd: boolean;
  /** `DEV_LOGIN=1`: the email-only sign-in at /auth/dev-login (never in production). */
  devLogin: boolean;
  /** Google OAuth client, or null when Google sign-in is off. */
  google: { clientId: string; clientSecret: string } | null;
  /** Emails that become active superadmins on sign-in. */
  superadminEmails: string[];
  /**
   * Status of a brand-new account that is neither the first account, a superadmin nor invited
   * to a team.
   */
  newUserStatus: 'active' | 'pending';
  /** OAuth scope name advertised to MCP clients. */
  oauthScope: string;
  /**
   * Prefix of every cookie the host sets (session, Google sign-in state, verifier and return
   * path). Never change it for a running app: renaming signs everyone out.
   */
  cookiePrefix: string;
}

/** Hosts the password-less dev sign-in may run on (a URL's hostname keeps IPv6 brackets). */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * This machine: localhost, 127.0.0.1, ::1, or a name under `.localhost`, which always resolves to
 * the loopback address (RFC 6761). open-compute serves each Worker at `<name>.<account>.localhost`.
 */
export const isLocalHost = (host: string) => LOCAL_HOSTS.has(host) || host.endsWith('.localhost');

/**
 * Why `c` must not start, or null. DEV_LOGIN signs anyone in by email alone, so it is refused
 * unless the public URL is this machine (it is also never offered when isProd).
 */
export function hostConfigProblem(c: Pick<HostConfig, 'devLogin' | 'publicUrl'>): string | null {
  if (!c.devLogin) return null;
  let host = '';
  try {
    host = new URL(c.publicUrl).hostname;
  } catch {}
  return isLocalHost(host)
    ? null
    : `DEV_LOGIN=1 signs anyone in by email alone; it is allowed only when the public URL is localhost, a name under .localhost or 127.0.0.1 (it is ${c.publicUrl}). Unset DEV_LOGIN.`;
}

/** `c`, or a throw (refusing to serve) when it is unsafe. */
export function assertHostConfig<C extends HostConfig>(c: C): C {
  const problem = hostConfigProblem(c);
  if (problem) throw new Error(problem);
  return c;
}

/**
 * What the host's sign-in, token and OAuth code works against: the account object's config and
 * database. Built by AccountObjectBase; functions take it (or just its `db`) explicitly.
 */
export interface HostCtx {
  config: HostConfig;
  /** The account object's database. */
  db: Db;
  /**
   * Runs `fn` as one storage transaction of the account object, one at a time with its ops
   * (a throw rolls back every write `fn` made through `db`).
   */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Runs in the sign-up transaction after a new user row is inserted (e.g. a personal team).
   * It runs inside the host transaction, which holds the account object's op queue: never call
   * executeOp or `transaction` from it (they wait on that queue and deadlock); write through `db`.
   */
  onUserCreated(db: Db, user: { id: string; email: string; name: string }): Promise<void>;
}

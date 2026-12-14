// What a variant app tells the web host: its public URL, sign-in options and naming. Set once at
// startup with configureHost, before the first request; read lazily by every route.

import type { Tx } from '@nrvo/kernel-pg';

export interface HostConfig {
  /** The app's name as people see it in OAuth metadata and sign-in errors ("AutoLogger", "Study"). */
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
   * to a team. AutoLogger: 'pending' (a superadmin approves sign-ups).
   */
  newUserStatus: 'active' | 'pending';
  /** Runs in the sign-up transaction after a new user row is inserted (e.g. a personal team). */
  onUserCreated?: (tx: Tx, user: { id: string; email: string; name: string }) => Promise<void>;
  /** OAuth scope name advertised to MCP clients. */
  oauthScope: string;
  /**
   * Prefix of every cookie the host sets (session, Google sign-in state, verifier and return
   * path): AutoLogger `al_` (its names must never change, or everyone is signed out), Study
   * `study_`.
   */
  cookiePrefix: string;
}

let config: HostConfig | null = null;

/** Hosts the password-less dev sign-in may run on. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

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
  return LOCAL_HOSTS.has(host)
    ? null
    : `DEV_LOGIN=1 signs anyone in by email alone; it is allowed only when the public URL is localhost or 127.0.0.1 (it is ${c.publicUrl}). Unset DEV_LOGIN.`;
}

/** Set the host's configuration; throws (refusing to start) when it is unsafe. */
export function configureHost(c: HostConfig): void {
  const problem = hostConfigProblem(c);
  if (problem) throw new Error(problem);
  config = c;
}

export function hostConfig(): HostConfig {
  if (!config) throw new Error('@nrvo/host-node: configureHost() was not called.');
  return config;
}

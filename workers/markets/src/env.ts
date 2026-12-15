// The market Worker's env: its Durable Object bindings and its settings (text bindings and
// secrets, declared in cloudflare.config.ts), and the host config built from them. Sign-in works as
// Study's (Google, or the email-only dev sign-in on localhost).

import type { HostConfig } from '@nrvo/host';
import type { AccountObject } from './objects/account.ts';
import type { DeskObject } from './objects/desk.ts';

export interface Env {
  ACCOUNT: DurableObjectNamespace<AccountObject>;
  DESK: DurableObjectNamespace<DeskObject>;
  /** services/analysis's origin (default http://127.0.0.1:8791). */
  ANALYSIS_URL?: string;
  /**
   * The secret shared with services/analysis (secret); without it every call to the service fails
   * with "The analysis service is not configured.".
   */
  ANALYSIS_SECRET?: string;
  /** Public origin, no trailing slash (OAuth issuer, sign-in redirects, MCP resource). */
  MARKETS_PUBLIC_URL?: string;
  /** `production` turns off the dev sign-in and marks cookies secure. */
  NODE_ENV?: string;
  /** `1`: the email-only dev sign-in (only when the public URL is localhost). */
  DEV_LOGIN?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Comma-separated emails that become superadmins on sign-in. */
  SUPERADMIN_EMAILS?: string;
  /** New accounts wait for a superadmin unless this is `0` (open sign-up). */
  MARKETS_REQUIRE_APPROVAL?: string;
}

const bool = (v: string | undefined) => v?.trim() === '1' || v?.trim() === 'true';
const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

export const isProd = (env: Env) => env.NODE_ENV === 'production';

/** The Worker's settings, read from its env. */
export function settings(env: Env) {
  const prod = isProd(env);
  const publicUrl = env.MARKETS_PUBLIC_URL?.trim();
  if (prod && !publicUrl)
    throw new Error(
      'MARKETS_PUBLIC_URL is not set: in production the Worker needs its public origin (OAuth issuer, sign-in redirects, MCP resource).',
    );
  return {
    publicUrl: (publicUrl || 'http://localhost:5186').replace(/\/$/, ''),
    devLogin: bool(env.DEV_LOGIN),
    google:
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
        : null,
    superadminEmails: list(env.SUPERADMIN_EMAILS),
    requireApproval: env.MARKETS_REQUIRE_APPROVAL?.trim()
      ? bool(env.MARKETS_REQUIRE_APPROVAL)
      : true,
  };
}

/** What the host's sign-in, OAuth and MCP code needs from the Worker. */
export function hostConfig(env: Env): HostConfig {
  const s = settings(env);
  return {
    appName: 'Markets',
    publicUrl: s.publicUrl,
    isProd: isProd(env),
    devLogin: s.devLogin,
    google: s.google,
    superadminEmails: s.superadminEmails,
    newUserStatus: s.requireApproval ? 'pending' : 'active',
    oauthScope: 'markets',
    cookiePrefix: 'markets_',
  };
}

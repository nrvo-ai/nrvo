// Study's Worker env: its Durable Object bindings and its settings (text bindings and secrets,
// declared in cloudflare.config.ts), and the host config built from them. Names and meanings are
// Postgres Study's (apps/study/server/src/env.ts) where it has them.

import type { HostConfig } from '@nrvo/host';
import type { AccountObject } from './objects/account.ts';
import type { SpaceObject } from './objects/space.ts';
import type { TeamObject } from './objects/team.ts';

export interface Env {
  ACCOUNT: DurableObjectNamespace<AccountObject>;
  SPACE: DurableObjectNamespace<SpaceObject>;
  TEAM: DurableObjectNamespace<TeamObject>;
  ASSETS?: Fetcher;
  /** Raw bytes of document snapshots (bucket study-documents). */
  DOCUMENTS: R2Bucket;
  DOC_FETCH_FLOW: Workflow;
  FEED_POLL_FLOW: Workflow;
  /** services/fetch's origin (default http://127.0.0.1:8790). */
  FETCH_URL?: string;
  /** The secret shared with services/fetch (secret); without it documents are never fetched. */
  FETCH_SECRET?: string;
  /** Public origin, no trailing slash (OAuth issuer, sign-in redirects, MCP resource). */
  STUDY_PUBLIC_URL?: string;
  /** `production` turns off the dev sign-in and marks cookies secure. */
  NODE_ENV?: string;
  /** `1`: the email-only dev sign-in (only when the public URL is localhost). */
  DEV_LOGIN?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Comma-separated emails that become superadmins on sign-in. */
  SUPERADMIN_EMAILS?: string;
  /** New accounts wait for a superadmin unless this is `0` (open sign-up). */
  STUDY_REQUIRE_APPROVAL?: string;
  /** PostHog project key (secret); without it no analytics are sent or loaded. */
  POSTHOG_KEY?: string;
  POSTHOG_HOST?: string;
}

const bool = (v: string | undefined) => v?.trim() === '1' || v?.trim() === 'true';
const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

export const isProd = (env: Env) => env.NODE_ENV === 'production';

/** Study's settings, read from the Worker env. */
export function settings(env: Env) {
  const prod = isProd(env);
  const publicUrl = env.STUDY_PUBLIC_URL?.trim();
  if (prod && !publicUrl)
    throw new Error(
      'STUDY_PUBLIC_URL is not set: in production Study needs its public origin (OAuth issuer, sign-in redirects, MCP resource).',
    );
  return {
    publicUrl: (publicUrl || 'http://localhost:5183').replace(/\/$/, ''),
    devLogin: bool(env.DEV_LOGIN),
    google:
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
        : null,
    superadminEmails: list(env.SUPERADMIN_EMAILS),
    requireApproval: env.STUDY_REQUIRE_APPROVAL?.trim() ? bool(env.STUDY_REQUIRE_APPROVAL) : true,
  };
}

/** The PostHog config (`key` absent: analytics off). */
export const posthogConfig = (env: Env) => ({
  key: env.POSTHOG_KEY?.trim() || undefined,
  host: env.POSTHOG_HOST?.trim() || 'https://us.i.posthog.com',
});

/** What the host's sign-in, OAuth and MCP code needs from Study. */
export function hostConfig(env: Env): HostConfig {
  const s = settings(env);
  return {
    appName: 'Study',
    publicUrl: s.publicUrl,
    isProd: isProd(env),
    devLogin: s.devLogin,
    google: s.google,
    superadminEmails: s.superadminEmails,
    newUserStatus: s.requireApproval ? 'pending' : 'active',
    oauthScope: 'study',
    cookiePrefix: 'study_',
  };
}

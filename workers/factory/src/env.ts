// Factory's Worker env: its Durable Object and Workflow bindings and its settings (text bindings
// and secrets, declared in cloudflare.config.ts), and the host config built from them.

import type { HostConfig } from '@nrvo/host';
import type { AccountObject } from './objects/account.ts';
import type { TeamObject } from './objects/team.ts';

export interface Env {
  ACCOUNT: DurableObjectNamespace<AccountObject>;
  TEAM: DurableObjectNamespace<TeamObject>;
  GITHUB_EVENT_FLOW: Workflow;
  PR_CHECK_FLOW: Workflow;
  ASSETS?: Fetcher;
  /** Public origin, no trailing slash (OAuth issuer, sign-in redirects, MCP resource). */
  FACTORY_PUBLIC_URL?: string;
  /** `production` turns off the dev sign-in and marks cookies secure. */
  NODE_ENV?: string;
  /** `1`: the email-only dev sign-in (only when the public URL is localhost). */
  DEV_LOGIN?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Comma-separated emails that become superadmins on sign-in. */
  SUPERADMIN_EMAILS?: string;
  /** New accounts wait for a superadmin unless this is `0` (open sign-up). */
  FACTORY_REQUIRE_APPROVAL?: string;
  GITHUB_APP_ID?: string;
  /** The GitHub App's private key (PEM). */
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_API_URL?: string;
  GITHUB_APP_SLUG?: string;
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

/** Factory's settings, read from the Worker env. */
export function settings(env: Env) {
  const prod = isProd(env);
  const publicUrl = env.FACTORY_PUBLIC_URL?.trim();
  if (prod && !publicUrl)
    throw new Error(
      'FACTORY_PUBLIC_URL is not set: in production Factory needs its public origin (OAuth issuer, sign-in redirects, MCP resource).',
    );
  return {
    publicUrl: (publicUrl || 'http://localhost:5184').replace(/\/$/, ''),
    devLogin: bool(env.DEV_LOGIN),
    google:
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
        : null,
    superadminEmails: list(env.SUPERADMIN_EMAILS),
    requireApproval: env.FACTORY_REQUIRE_APPROVAL?.trim()
      ? bool(env.FACTORY_REQUIRE_APPROVAL)
      : true,
    github: {
      appId: env.GITHUB_APP_ID || null,
      privateKey: env.GITHUB_APP_PRIVATE_KEY || null,
      webhookSecret: env.GITHUB_WEBHOOK_SECRET || null,
      clientId: env.GITHUB_APP_CLIENT_ID || null,
      clientSecret: env.GITHUB_APP_CLIENT_SECRET || null,
      apiUrl: (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, ''),
      appSlug: env.GITHUB_APP_SLUG || null,
    },
  };
}

/** The PostHog config (`key` absent: analytics off). */
export const posthogConfig = (env: Env) => ({
  key: env.POSTHOG_KEY?.trim() || undefined,
  host: env.POSTHOG_HOST?.trim() || 'https://us.i.posthog.com',
});

export type Settings = ReturnType<typeof settings>;

export const githubConfigured = (s: Settings) =>
  Boolean(s.github.appId && s.github.privateKey && s.github.webhookSecret && s.github.appSlug);

/** What the host's sign-in, OAuth and MCP code needs from Factory. */
export function hostConfig(env: Env): HostConfig {
  const s = settings(env);
  return {
    appName: 'Factory',
    publicUrl: s.publicUrl,
    isProd: isProd(env),
    devLogin: s.devLogin,
    google: s.google,
    superadminEmails: s.superadminEmails,
    newUserStatus: s.requireApproval ? 'pending' : 'active',
    oauthScope: 'factory',
    // Never al_ or study_: on one host name (localhost) the apps' cookies must not collide.
    cookiePrefix: 'factory_',
  };
}

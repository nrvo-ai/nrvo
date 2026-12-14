// Factory's settings, read once from the environment (`.env.factory` at the repo root).

const bool = (v: string | undefined) => v === '1' || v === 'true';
const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

export const isProd = process.env.NODE_ENV === 'production';

/** A setting Factory cannot guess: refuse to start without it. */
function required(name: string, why: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set: ${why}`);
  return v;
}

/** A comma list of GitHub logins, or '*' for no restriction. */
export type Allowlist = readonly string[] | '*';

/**
 * An allowlist setting: '*' when set to `*`, or when unset outside production (development keeps
 * today's behaviour). In production it must be set, so the lock can't fall off on a redeploy.
 */
export function allowlist(name: string, raw: string | undefined, prod: boolean): Allowlist {
  const v = raw?.trim() ?? '';
  if (v === '*' || (!v && !prod)) return '*';
  const items = list(v);
  if (items.length === 0)
    throw new Error(`${name} is not set: list the GitHub logins Factory accepts, or * for any.`);
  return items;
}

/** Whether `login` is on `list` (case-insensitive; '*' allows any). */
export const allows = (list: Allowlist, login: string): boolean =>
  list === '*' || (login !== '' && list.includes(login.toLowerCase()));

export const env = {
  // Never DATABASE_URL: on a shared machine that is AutoLogger's database.
  databaseUrl: required('FACTORY_DATABASE_URL', 'Factory needs its own Postgres database.'),
  port: Number(process.env.FACTORY_PORT ?? process.env.PORT ?? 8791),
  publicUrl: (isProd
    ? required(
        'FACTORY_PUBLIC_URL',
        'in production Factory needs its public origin (OAuth issuer, sign-in redirects, MCP resource).',
      )
    : (process.env.FACTORY_PUBLIC_URL ?? 'http://localhost:5184')
  ).replace(/\/$/, ''),
  devLogin: bool(process.env.DEV_LOGIN),
  google:
    process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET }
      : null,
  superadminEmails: list(process.env.SUPERADMIN_EMAILS),
  /** New accounts wait for a superadmin unless FACTORY_REQUIRE_APPROVAL=0 (open sign-up). */
  requireApproval: process.env.FACTORY_REQUIRE_APPROVAL?.trim()
    ? bool(process.env.FACTORY_REQUIRE_APPROVAL.trim())
    : true,
  github: {
    appId: process.env.GITHUB_APP_ID || null,
    privateKeyPath: process.env.GITHUB_APP_PRIVATE_KEY_PATH || null,
    webhookSecret: process.env.GITHUB_WEBHOOK_SECRET || null,
    clientId: process.env.GITHUB_APP_CLIENT_ID || null,
    clientSecret: process.env.GITHUB_APP_CLIENT_SECRET || null,
    apiUrl: (process.env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, ''),
    appSlug: process.env.GITHUB_APP_SLUG || null,
  },
  /** Who Factory accepts GitHub deliveries and installation claims from (github/webhook.ts). */
  allow: {
    /** Installation accounts Factory accepts (deliveries and claims). */
    accounts: allowlist(
      'FACTORY_GITHUB_ACCOUNTS',
      process.env.FACTORY_GITHUB_ACCOUNTS,
      isProd,
    ) as Allowlist,
    /** Senders whose deliveries Factory accepts, besides its own App and CI results. */
    users: allowlist('FACTORY_GITHUB_USERS', process.env.FACTORY_GITHUB_USERS, isProd) as Allowlist,
  },
  webDist: process.env.FACTORY_WEB_DIST ?? null,
};

/** A function, not a constant: tests set env.github to exercise the configured path. */
export const githubConfigured = () =>
  Boolean(
    env.github.appId && env.github.privateKeyPath && env.github.webhookSecret && env.github.appSlug,
  );

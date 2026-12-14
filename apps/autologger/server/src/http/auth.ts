// Human sign-in: Google OAuth (or dev email login) → DB-backed session cookie. The routes are
// @nrvo/host-node's; AutoLogger configures them here (new accounts wait for a superadmin).

import { configureHost } from '@nrvo/host-node';
import { env, googleConfigured, isProd } from '../env.ts';

configureHost({
  appName: 'AutoLogger',
  publicUrl: env.publicUrl,
  isProd,
  devLogin: env.devLogin,
  google: googleConfigured
    ? { clientId: env.google.clientId!, clientSecret: env.google.clientSecret! }
    : null,
  superadminEmails: env.superadminEmails,
  newUserStatus: 'pending',
  oauthScope: 'autologger',
  // Cookie names stay al_session, al_oauth_state, … (renaming them signs everyone out).
  cookiePrefix: 'al_',
});

export {
  actorFromSessionToken,
  authRoutes,
  createAuthSession,
  safeReturn,
  sessionCookie,
  sessionTokenFromCookieHeader,
  upsertUser,
} from '@nrvo/host-node';

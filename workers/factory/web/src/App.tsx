// Factory's web app: sign-in, then for the chosen team the board, the hold queue and setup.
// Built from @nrvo/ui's primitives with Factory's adapter.

import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  type ConsentCopy,
  ConsentScreen,
  Input,
  UiRoot,
} from '@nrvo/ui';
import { type FormEvent, type ReactNode, useEffect, useState } from 'react';
import { Redirect, Route, Switch } from 'wouter';
import { factoryUi } from './adapter.ts';
import { identifyUser, initAnalytics } from './analytics.ts';
import { errorMessage, qk, RpcError, useCapabilities, useOp } from './api.ts';
import { LoadError, Loading, Muted } from './parts.tsx';
import { Board } from './screens/Board.tsx';
import { Held } from './screens/Held.tsx';
import { Setup } from './screens/Setup.tsx';
import { Shell, TeamProvider } from './shell.tsx';

export function App() {
  return (
    <UiRoot adapter={factoryUi}>
      <Switch>
        <Route path="/oauth/consent">
          <Gate bare>
            <FactoryConsent />
          </Gate>
        </Route>
        <Route>
          <Gate>
            <Switch>
              <Route path="/" component={Board} />
              <Route path="/held" component={Held} />
              <Route path="/setup" component={Setup} />
              <Route>
                <Redirect to="/" />
              </Route>
            </Switch>
          </Gate>
        </Route>
      </Switch>
    </UiRoot>
  );
}

/** What an agent connecting over OAuth may do in Factory, on the shared consent screen. */
const FACTORY_CONSENT: ConsentCopy = {
  appName: 'Factory',
  access:
    "it can see your teams' boards, claim and move cards, register orchestrators and leads, and get GitHub tokens for its leads. Approving held requests, connecting GitHub and managing teams and tokens stay with you in this app.",
  footer:
    'Every change it makes is logged under your name. To cut off its access, remove the connection in the app you are connecting.',
};

/** `/oauth/consent`: an agent asks to act as the signed-in user (a page of its own, no team). */
function FactoryConsent() {
  const me = useOp(qk.me, 'me.get', {}, { retry: false });
  return <ConsentScreen user={me.data?.user ?? null} copy={FACTORY_CONSENT} />;
}

/**
 * Shows the sign-in screen until the session cookie names an active account, then its teams
 * (`bare`: the children alone, outside the team shell).
 */
function Gate({ children, bare = false }: { children: ReactNode; bare?: boolean }) {
  const me = useOp(qk.me, 'me.get', {}, { retry: false });
  const caps = useCapabilities();
  const posthog = caps.data?.posthog ?? null;
  const userId = me.data?.user.id;
  useEffect(() => {
    initAnalytics(posthog);
  }, [posthog]);
  useEffect(() => {
    if (posthog && userId) identifyUser(userId);
  }, [posthog, userId]);
  if (me.isPending)
    return (
      <Shell>
        <Loading />
      </Shell>
    );
  if (me.error instanceof RpcError && me.error.code === 'unauthenticated') return <SignIn />;
  if (me.error)
    return (
      <Shell>
        <p role="alert" className="text-si-muted">
          {errorMessage(me.error)}
        </p>
      </Shell>
    );
  if (me.data.user.status === 'pending')
    return (
      <Shell>
        <Muted>Your account is waiting for an administrator to approve it.</Muted>
      </Shell>
    );
  const user = me.data.user;
  if (bare) return <>{children}</>;
  return (
    <TeamProvider
      fallback={(teams) => (
        <Shell user={user}>
          {teams.error ? (
            <LoadError what="your teams" query={teams} />
          ) : teams.data ? (
            <Muted>You belong to no team yet.</Muted>
          ) : (
            <Loading />
          )}
        </Shell>
      )}
    >
      <Shell user={user}>{children}</Shell>
    </TeamProvider>
  );
}

function SignIn() {
  const caps = useCapabilities();
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const devLogin = async (e: FormEvent) => {
    e.preventDefault();
    const r = await fetch('/auth/dev-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (r.ok) location.reload();
    else
      setError(
        ((await r.json()) as { error?: { message?: string } }).error?.message ?? 'Sign-in failed.',
      );
  };
  return (
    <Shell>
      <Card className="mx-auto mt-10 max-w-md">
        <CardHeader>
          <CardTitle>Sign in to Factory</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <p className="text-sm text-si-muted">
            The board for your agent factory: every request is a card, worked by a lead agent until
            its pull request merges.
          </p>
          {caps.data?.googleAuth && (
            <Button
              render={
                <a
                  href={`/auth/google/start?return=${encodeURIComponent(location.pathname + location.search)}`}
                >
                  Continue with Google
                </a>
              }
            />
          )}
          {caps.data?.devLogin && (
            <form onSubmit={devLogin} className="flex flex-col gap-2">
              <label htmlFor="dev-email" className="text-sm">
                Dev sign-in (local only)
              </label>
              <Input
                id="dev-email"
                type="email"
                required
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <Button type="submit">Sign in</Button>
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
            </form>
          )}
          {caps.data && !caps.data.googleAuth && !caps.data.devLogin && (
            <p className="text-sm text-si-muted">
              No sign-in method is configured on this server. Set GOOGLE_CLIENT_ID and
              GOOGLE_CLIENT_SECRET (or DEV_LOGIN=1 for local development).
            </p>
          )}
        </CardContent>
      </Card>
    </Shell>
  );
}

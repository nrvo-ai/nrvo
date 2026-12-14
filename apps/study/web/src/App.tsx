// Study's web app: sign-in, your spaces, and per space its home, wiki, sources, documents,
// recordings, skills and exports. Built from @nrvo/ui's primitives and wiki views with Study's adapter.

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  type ConsentCopy,
  ConsentScreen,
  Input,
  UiProvider,
  UiRoot,
} from '@nrvo/ui';
import { type FormEvent, lazy, type ReactNode, Suspense, useEffect, useState } from 'react';
import { Link, Redirect, Route, Switch, useLocation, useParams } from 'wouter';
import { studyUi, useSpaceUi } from './adapter.ts';
import { errorMessage, qk, RpcError, useCapabilities, useOp, usePorted, useWrite } from './api.ts';
import { ErrorText, LabeledField, LoadError, Loading, Muted, QueryState } from './parts.tsx';
import { DocumentsScreen } from './screens/documents.tsx';
import { SpaceHome } from './screens/home.tsx';
import { SourcesScreen } from './screens/sources.tsx';
import { TokensScreen } from './screens/tokens.tsx';
import { WikiList } from './screens/wikiList.tsx';
import { ScreenHeader, Shell } from './shell.tsx';

// The heavy screens (Markdown, diffs, the reader) load on first visit.
const WikiPageScreen = lazy(() =>
  import('./screens/wikiPage.tsx').then((m) => ({ default: m.WikiPageScreen })),
);
const DocumentReader = lazy(() =>
  import('./screens/reader.tsx').then((m) => ({ default: m.DocumentReader })),
);
const SkillsScreen = lazy(() =>
  import('./screens/skills.tsx').then((m) => ({ default: m.SkillsScreen })),
);
const RecordingsScreen = lazy(() =>
  import('./screens/recordings.tsx').then((m) => ({ default: m.RecordingsScreen })),
);
const RecordingPage = lazy(() =>
  import('./screens/recordings.tsx').then((m) => ({ default: m.RecordingPage })),
);
const ExportsScreen = lazy(() =>
  import('./screens/exports.tsx').then((m) => ({ default: m.ExportsScreen })),
);

export function App() {
  return (
    <UiRoot adapter={studyUi}>
      <Gate>
        <Switch>
          <Route path="/" component={SpacesScreen} />
          <Route path="/tokens" component={TokensScreen} />
          <Route path="/oauth/consent" component={StudyConsent} />
          <Route path="/s/:spaceId" nest>
            <SpaceLayout />
          </Route>
          <Route>
            <Redirect to="/" />
          </Route>
        </Switch>
      </Gate>
    </UiRoot>
  );
}

/** What an agent connecting over OAuth may do in Study, on the shared consent screen. */
const STUDY_CONSENT: ConsentCopy = {
  appName: 'Study',
  access:
    'it can read your spaces and documents, propose documents and sources, and write wiki pages. Approving sources and documents, skill approval and exports stay with you in this app.',
  footer:
    'Every change it makes is logged under your name and can be undone from a space’s recent changes. Revoke access any time under Connect an agent.',
};

/** `/oauth/consent`: an agent asks to act as the signed-in user. */
function StudyConsent() {
  const me = useOp(qk.me, 'me.get', {});
  return <ConsentScreen user={me.data?.user ?? null} copy={STUDY_CONSENT} />;
}

/** Shows the sign-in screen until the session cookie names an active account. */
function Gate({ children }: { children: ReactNode }) {
  const me = useOp(qk.me, 'me.get', {}, { retry: false });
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
        <p className="text-si-muted">Your account is waiting for an administrator to approve it.</p>
      </Shell>
    );
  return <Shell user={me.data.user}>{children}</Shell>;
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
          <CardTitle>Sign in to Study</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <p className="text-sm text-si-muted">
            Build a cited research wiki from sources you trust, and turn it into Claude Code skills
            and agents.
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

function SpacesScreen() {
  const spaces = useOp(qk.spaces, 'spaces.list', {});
  const create = useWrite('spaces.create', () => [qk.spaces]);
  const [name, setName] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) create.mutate({ name }, { onSuccess: () => setName('') });
  };
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
      <ScreenHeader
        title="Your spaces"
        description="A space is a research topic or a course: its trusted sources, the documents read from them, its wiki and the skills built from it."
      />
      {spaces.error ? (
        <LoadError what="your spaces" query={spaces} />
      ) : !spaces.data ? (
        <Loading />
      ) : spaces.data.length ? (
        <ul className="grid gap-3 sm:grid-cols-2">
          {spaces.data.map((s) => (
            <li key={s.id}>
              <Link
                href={`/s/${s.id}`}
                className="block h-full rounded-card border border-si-line bg-si-panel p-4 outline-none transition-colors hover:border-(--si-line-strong) focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                <div className="flex items-start gap-2">
                  <span className="min-w-0 flex-1 font-medium break-words">{s.name}</span>
                  <Badge variant="outline">{s.code}</Badge>
                </div>
                <p className="mt-1 line-clamp-2 text-sm text-si-muted">
                  {s.description || `${s.topicMap.length} seed topics`}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-si-muted">No spaces yet. Create one below, or run the seed.</p>
      )}
      <form onSubmit={submit} className="flex max-w-xl flex-wrap items-end gap-2">
        <LabeledField id="new-space" label="New space" className="min-w-0 flex-1">
          <Input
            id="new-space"
            placeholder="e.g. Distributed systems reading"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </LabeledField>
        <Button type="submit" disabled={create.isPending}>
          {create.isPending ? 'Creating…' : 'Create space'}
        </Button>
      </form>
      <ErrorText error={create.error} />
    </div>
  );
}

function SpaceLayout() {
  const { spaceId } = useParams<{ spaceId: string }>();
  const ui = useSpaceUi(spaceId);
  const space = useOp(qk.space(spaceId), 'spaces.get', { spaceId });
  // Areas this server does not run yet have no routes: their URLs answer "no such page".
  const has = usePorted();
  return (
    <QueryState what="this space" query={space}>
      {(s) => (
        <UiProvider adapter={ui}>
          <SpaceTitle name={s.name} />
          <Suspense fallback={<Loading />}>
            <Switch>
              <Route path="/">
                <SpaceHome space={s} />
              </Route>
              {has('wiki') && (
                <>
                  <Route path="/wiki">
                    <WikiList space={s} />
                  </Route>
                  <Route path="/wiki/:pageId">
                    {(p) => <WikiPageScreen key={p.pageId} space={s} pageId={p.pageId} />}
                  </Route>
                </>
              )}
              {has('documents') && (
                <>
                  <Route path="/sources">
                    <ScreenHeader
                      title="Sources"
                      description="The allowlist: sites, feeds and channels agents may read from, with how much each is trusted."
                    />
                    <SourcesScreen space={s} />
                  </Route>
                  <Route path="/documents">
                    <ScreenHeader
                      title="Documents"
                      description="What agents found on the allowlist or proposed from elsewhere. Approved documents are fetched and can be cited."
                    />
                    <DocumentsScreen space={s} />
                  </Route>
                  <Route path="/documents/:documentId">
                    {(p) => (
                      <DocumentReader key={p.documentId} space={s} documentId={p.documentId} />
                    )}
                  </Route>
                </>
              )}
              {has('wiki') && (
                <>
                  <Route path="/skills">
                    <ScreenHeader title="Skills and agents" />
                    <SkillsScreen space={s} />
                  </Route>
                  <Route path="/exports">
                    <ScreenHeader
                      title="Exports"
                      description="Ship the approved skill and agent pages as a Claude Code plugin."
                    />
                    <ExportsScreen space={s} />
                  </Route>
                </>
              )}
              {has('recordings') && (
                <>
                  <Route path="/recordings">
                    <ScreenHeader
                      title="Recordings"
                      description="Talks and lectures, transcribed so the wiki can cite them by the moment."
                    />
                    <RecordingsScreen space={s} />
                  </Route>
                  <Route path="/recordings/:recordingId">
                    {(p) => (
                      <RecordingPage key={p.recordingId} space={s} recordingId={p.recordingId} />
                    )}
                  </Route>
                </>
              )}
              <Route>
                <NotFound>There is no such page in this space.</NotFound>
              </Route>
            </Switch>
          </Suspense>
        </UiProvider>
      )}
    </QueryState>
  );
}

/**
 * Names the tab after the space, again on every route change (a wiki page then names it after
 * itself: its effect runs after this one).
 */
function SpaceTitle({ name }: { name: string }) {
  const [path] = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `path` is the trigger
  useEffect(() => {
    document.title = `${name} · Study`;
  }, [name, path]);
  return null;
}

function NotFound({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-2">
      <h2 className="text-lg font-semibold">Not found</h2>
      <Muted>{children}</Muted>
      <Link href="/" className="text-sm text-primary underline-offset-2 hover:underline">
        Back to the space overview
      </Link>
    </div>
  );
}

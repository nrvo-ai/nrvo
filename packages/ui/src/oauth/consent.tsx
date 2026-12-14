// `/oauth/consent?request=<id>`: an agent (an MCP client such as a claude.ai connector) asks to act
// as the signed-in user. The host's /oauth/authorize sends the browser here; Approve / Deny posts
// the decision to the host's consent API and follows its redirect back to the client. The app's
// sign-in gate around the route signs the user in first (and keeps this URL); the app supplies
// what an agent can do there (`ConsentCopy`).

import { type ReactNode, useEffect, useState } from 'react';
import { Button } from '../primitives/button';
import { Card, CardContent, CardHeader, CardTitle } from '../primitives/card';

export interface ConsentRequest {
  clientName: string;
  redirectHost: string;
  scope: string;
  expiresAt: string;
}

/** The app's words: its name, what an agent can do as the user, and how to undo or revoke. */
export interface ConsentCopy {
  appName: string;
  /** Follows "with exactly your access: ". */
  access: string;
  footer: string;
}

export class ConsentError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The host's cookie-authenticated consent API (not an op: it is part of the OAuth server). */
export async function consentApi<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/oauth/requests/${path}`, {
      credentials: 'same-origin',
      ...init,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    throw new ConsentError(
      'network',
      "Couldn't reach the server. Check your connection and try again.",
    );
  }
  const body = (await res.json().catch(() => null)) as
    | { ok: true; data: T }
    | { ok: false; error: { code: string; message: string } }
    | null;
  if (!body) throw new ConsentError('network', `Unexpected response (${res.status}).`);
  if (!body.ok) throw new ConsentError(body.error.code, body.error.message);
  return body.data;
}

const messageOf = (e: unknown) =>
  e instanceof Error ? e.message : 'Something went wrong. Try again.';

function Frame({ children }: { children: ReactNode }) {
  return (
    <Card className="mx-auto mt-10 max-w-md">
      <CardHeader>
        <CardTitle>Connect an agent</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">{children}</CardContent>
    </Card>
  );
}

export type ConsentState =
  | { kind: 'problem'; message: string }
  | { kind: 'loading' }
  | { kind: 'ready'; request: ConsentRequest; user: { name: string; email: string } };

/** The consent screen for one state (no data loading: ConsentScreen does that). */
export function ConsentPanel({
  state,
  copy,
  deciding,
  error,
  onDecide,
}: {
  state: ConsentState;
  copy: ConsentCopy;
  deciding: 'approve' | 'deny' | null;
  error: string | null;
  onDecide: (approve: boolean) => void;
}) {
  if (state.kind === 'problem')
    return (
      <Frame>
        <p role="alert" className="text-sm text-destructive">
          {state.message}
        </p>
        <p className="text-sm text-si-muted">Start connecting again from your app.</p>
      </Frame>
    );
  if (state.kind === 'loading')
    return (
      <Frame>
        <p className="text-sm text-si-muted">Loading request…</p>
      </Frame>
    );
  const { request, user } = state;
  return (
    <Frame>
      <p className="font-semibold">
        {request.clientName} wants to access {copy.appName} as you
      </p>
      <p className="text-sm text-si-muted">
        It will act as <span className="text-si-fg">{user.name || user.email}</span>, with exactly
        your access: {copy.access}
      </p>
      <dl className="divide-y divide-si-line rounded-md border border-si-line px-3 text-sm">
        <div className="flex justify-between gap-3 py-2">
          <dt className="text-si-muted">Returns to</dt>
          <dd className="truncate">{request.redirectHost}</dd>
        </div>
        <div className="flex justify-between gap-3 py-2">
          <dt className="text-si-muted">Scope</dt>
          <dd>{request.scope || '—'}</dd>
        </div>
      </dl>
      <p className="text-sm text-si-muted">{copy.footer}</p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-col gap-2">
        <Button disabled={deciding !== null} onClick={() => onDecide(true)}>
          {deciding === 'approve' ? 'Approving…' : 'Approve'}
        </Button>
        <Button variant="outline" disabled={deciding !== null} onClick={() => onDecide(false)}>
          {deciding === 'deny' ? 'Denying…' : 'Deny'}
        </Button>
      </div>
      <p className="text-xs text-si-muted">Signed in as {user.email}</p>
    </Frame>
  );
}

/** The page at `/oauth/consent`: loads the request named in `?request=` and posts the decision. */
export function ConsentScreen({
  user,
  copy,
}: {
  user: { name: string; email: string } | null;
  copy: ConsentCopy;
}) {
  const requestId = new URLSearchParams(location.search).get('request') ?? '';
  const [request, setRequest] = useState<ConsentRequest | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<'approve' | 'deny' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!requestId) return;
    let live = true;
    consentApi<ConsentRequest>(encodeURIComponent(requestId)).then(
      (r) => live && setRequest(r),
      (e) => live && setLoadError(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [requestId]);

  const decide = async (approve: boolean) => {
    setDeciding(approve ? 'approve' : 'deny');
    setError(null);
    try {
      const { redirectTo } = await consentApi<{ redirectTo: string }>(
        `${encodeURIComponent(requestId)}/decision`,
        { method: 'POST', body: JSON.stringify({ approve }) },
      );
      window.location.assign(redirectTo);
    } catch (e) {
      setError(messageOf(e));
      setDeciding(null);
    }
  };

  const state: ConsentState = !requestId
    ? { kind: 'problem', message: 'This link is missing its authorization request.' }
    : loadError
      ? { kind: 'problem', message: loadError }
      : request && user
        ? { kind: 'ready', request, user }
        : { kind: 'loading' };
  return (
    <ConsentPanel
      state={state}
      copy={copy}
      deciding={deciding}
      error={error}
      onDecide={(approve) => void decide(approve)}
    />
  );
}

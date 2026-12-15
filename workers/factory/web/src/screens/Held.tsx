// The hold queue: @agent messages from people outside the repository, newest first, waiting for
// an owner or admin to let them through to the agents (Approve) or drop them (Dismiss). A body is
// text someone wrote on GitHub: shown as plain, escaped text, never rendered.

import type { MessageSummary } from '@nrvo/factory/contract';
import { Badge, Button } from '@nrvo/ui';
import { useConfirm } from '@nrvo/ui/patterns';
import { ExternalLink } from 'lucide-react';
import { LIVE, qk, useOp, useWrite } from '../api.ts';
import { ago, ErrorText, LoadError, Loading, Muted, useDocumentTitle, useNow } from '../parts.tsx';
import { canManage, ScreenHeader, useTeam } from '../shell.tsx';

export function Held() {
  const { team } = useTeam();
  useDocumentTitle('Held');
  const now = useNow();
  const held = useOp(
    [...qk.messages(team.id), 'held'],
    'messages.list',
    { teamId: team.id, states: ['held'] },
    LIVE,
  );
  const decides = canManage(team);
  return (
    <div className="flex max-w-4xl flex-col gap-4">
      <ScreenHeader
        title="Held"
        description={
          decides
            ? 'Requests and comments from people outside the repository wait here. Approve sends one on to the agents; Dismiss drops it.'
            : 'Requests and comments from people outside the repository wait here until an owner or admin decides them.'
        }
      />
      {held.error ? (
        <LoadError what="the held messages" query={held} />
      ) : !held.data ? (
        <Loading />
      ) : held.data.length ? (
        <ul className="flex flex-col gap-3">
          {held.data.map((m) => (
            <li key={m.id}>
              <HeldMessage message={m} decides={decides} now={now} />
            </li>
          ))}
        </ul>
      ) : (
        <Muted>Nothing is held. Messages from outside the repository will wait here.</Muted>
      )}
    </div>
  );
}

const KIND_LABEL: Record<string, string> = {
  new_request: 'New request',
  comment: 'Comment',
  review: 'Review',
  review_comment: 'Review comment',
};

function HeldMessage({
  message: m,
  decides,
  now,
}: {
  message: MessageSummary;
  decides: boolean;
  now: number;
}) {
  const { team } = useTeam();
  const invalidates = () => [qk.messages(team.id), qk.cards(team.id)];
  const decide = useWrite('messages.decide', invalidates);
  const { confirm, confirmElement } = useConfirm();
  const busy = decide.isPending;
  const approving = busy && decide.variables?.decision === 'approve';
  const askDismiss = async () => {
    const ok = await confirm({
      title: 'Dismiss this message?',
      message:
        m.kind === 'new_request'
          ? 'The agents never see it, and its card is closed.'
          : 'The agents never see it.',
      confirmLabel: 'Dismiss',
      danger: true,
    });
    if (ok) decide.mutate({ messageId: m.id, decision: 'dismiss' });
  };
  return (
    <article className="flex flex-col gap-3 rounded-card border border-si-line bg-si-panel p-4">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="font-semibold">{m.authorLogin}</span>
        <Badge variant="outline">{m.authorAssociation.toLowerCase().replace(/_/g, ' ')}</Badge>
        <Badge variant="secondary">{KIND_LABEL[m.kind] ?? m.kind}</Badge>
        {/^https:\/\//.test(m.url) ? (
          <a
            href={m.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline"
          >
            {m.repoFullName}#{m.number}
            <ExternalLink className="size-3" aria-hidden />
            <span className="sr-only">(opens GitHub)</span>
          </a>
        ) : (
          <span>
            {m.repoFullName}#{m.number}
          </span>
        )}
        <span className="ml-auto text-xs text-si-dim">{ago(m.createdAt, now)}</span>
      </header>
      {/* Text, never Markdown or HTML: React escapes it. */}
      <p className="max-h-80 overflow-y-auto font-mono text-[0.8125rem] whitespace-pre-wrap break-words text-si-fg">
        {m.body || <span className="text-si-dim">(no text)</span>}
      </p>
      {decides && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            disabled={busy}
            onClick={() => decide.mutate({ messageId: m.id, decision: 'approve' })}
          >
            {approving ? 'Approving…' : 'Approve'}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={askDismiss}>
            Dismiss
          </Button>
          <ErrorText error={decide.error} />
        </div>
      )}
      {confirmElement}
    </article>
  );
}

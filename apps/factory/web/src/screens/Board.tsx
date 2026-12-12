// The board: the team's cards by lane, each with its repo, lead, pull request and age, warning
// when its lead has gone quiet or a message waits too long; the New card dialog; and a banner
// when the orchestrator is offline. Polls (LIVE) so agents' moves show up.

import type { BoardCard, CardLane } from '@nrvo/factory-server/contract';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Input,
  NativeSelect,
  NativeSelectOption,
  Textarea,
} from '@nrvo/ui';
import { Dialog } from '@nrvo/ui/patterns';
import { CircleAlert, ExternalLink, Plus, PowerOff } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Link } from 'wouter';
import { LIVE, qk, useOp, useWrite } from '../api.ts';
import {
  ageMs,
  ago,
  ErrorText,
  LabeledField,
  LoadError,
  Loading,
  Muted,
  ORCHESTRATOR_STALE_MS,
  useDocumentTitle,
  useNow,
} from '../parts.tsx';
import { ScreenHeader, useTeam } from '../shell.tsx';

/** The board's lanes, left to right; closed cards are not shown. */
const LANES: { lane: CardLane; label: string }[] = [
  { lane: 'requested', label: 'Requested' },
  { lane: 'starting', label: 'Starting' },
  { lane: 'building', label: 'Building' },
  { lane: 'in_review', label: 'In review' },
  { lane: 'blocked', label: 'Blocked' },
  { lane: 'merged', label: 'Merged' },
];

const MIN = 60_000;
/** A lead silent this long is probably gone. */
const LEAD_STALE_MS = 5 * MIN;
/** A message left this long without an answer needs a look. */
const MESSAGE_STALE_MS = 10 * MIN;

export function Board() {
  const { team } = useTeam();
  useDocumentTitle('Board');
  const now = useNow();
  const cards = useOp(qk.cards(team.id), 'cards.list', { teamId: team.id }, LIVE);
  const [creating, setCreating] = useState(false);
  return (
    <div className="flex flex-col gap-4">
      <ScreenHeader
        title="Board"
        description="Every request is a card. The orchestrator starts a lead for each one; the lead moves it along until its pull request merges."
        actions={
          <Button onClick={() => setCreating(true)}>
            <Plus aria-hidden />
            New card
          </Button>
        }
      />
      <OrchestratorBanner now={now} />
      {cards.error ? (
        <LoadError what="the board" query={cards} />
      ) : !cards.data ? (
        <Loading />
      ) : (
        <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-3 @6xl:grid-cols-6">
          {LANES.map(({ lane, label }) => (
            <Lane
              key={lane}
              label={label}
              cards={cards.data.filter((c) => c.lane === lane)}
              now={now}
            />
          ))}
        </div>
      )}
      {creating && <NewCardDialog onClose={() => setCreating(false)} />}
    </div>
  );
}

function OrchestratorBanner({ now }: { now: number }) {
  const { team } = useTeam();
  const status = useOp(qk.orchestrator(team.id), 'orchestrator.status', { teamId: team.id }, LIVE);
  if (status.data === undefined) return null;
  const o = status.data;
  if (o && ageMs(o.lastSeenAt, now) <= ORCHESTRATOR_STALE_MS) return null;
  return (
    <Alert variant="destructive" role="status">
      <PowerOff aria-hidden />
      <AlertTitle>Orchestrator offline</AlertTitle>
      <AlertDescription>
        {o
          ? `The orchestrator on ${o.host} was last seen ${o.lastSeenAt ? ago(o.lastSeenAt, now) : 'never'}. New cards wait until it is back.`
          : 'No orchestrator is running for this team, so new cards wait in Requested.'}{' '}
        <Link href="/setup" className="underline underline-offset-2">
          How to start one
        </Link>
      </AlertDescription>
    </Alert>
  );
}

function Lane({ label, cards, now }: { label: string; cards: BoardCard[]; now: number }) {
  const id = `lane-${label.toLowerCase().replace(/\s+/g, '-')}`;
  return (
    <section
      aria-labelledby={id}
      className="flex min-w-0 flex-col gap-2 rounded-card border border-si-line bg-si-panel p-2"
    >
      <h2 id={id} className="flex items-center gap-2 px-1 text-sm font-semibold">
        {label}
        <span className="text-si-dim tabular-nums">{cards.length}</span>
      </h2>
      {cards.length ? (
        <ul className="flex flex-col gap-2">
          {cards.map((c) => (
            <li key={c.id}>
              <CardItem card={c} now={now} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-1 pb-1 text-sm text-si-dim">No cards.</p>
      )}
    </section>
  );
}

/** Why a card needs a look, if it does. */
function warnings(c: BoardCard, now: number): string[] {
  const out: string[] = [];
  if (c.leadLabel && ageMs(c.leadLastSeenAt, now) > LEAD_STALE_MS)
    out.push(
      c.leadLastSeenAt ? `Lead last seen ${ago(c.leadLastSeenAt, now)}` : 'Lead has not checked in',
    );
  if (c.waitingSince && ageMs(c.waitingSince, now) > MESSAGE_STALE_MS)
    out.push(`A message has waited ${ago(c.waitingSince, now).replace(/ ago$/, '')}`);
  return out;
}

function CardItem({ card: c, now }: { card: BoardCard; now: number }) {
  const warn = warnings(c, now);
  const prUrl = c.prNumber ? `https://github.com/${c.repoFullName}/pull/${c.prNumber}` : null;
  return (
    <article
      className={
        warn.length
          ? 'flex flex-col gap-1.5 rounded-ctl border border-(--si-danger-line) bg-si-bg p-2.5'
          : 'flex flex-col gap-1.5 rounded-ctl border border-si-line bg-si-bg p-2.5'
      }
    >
      <p className="truncate text-xs text-si-muted">{c.repoFullName}</p>
      <h3 className="text-sm font-medium break-words">{c.title}</h3>
      <div className="flex flex-wrap items-center gap-1.5">
        {c.held && <Badge variant="secondary">Held</Badge>}
        {c.leadLabel && (
          // The label as GitHub shows it, not upper-cased like other badges.
          <Badge variant="outline" className="normal-case tracking-normal">
            {c.leadLabel}
          </Badge>
        )}
        {prUrl && (
          <a
            href={prUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-xs text-primary underline-offset-2 hover:underline"
          >
            #{c.prNumber}
            <ExternalLink className="size-3" aria-hidden />
            <span className="sr-only">(pull request, opens GitHub)</span>
          </a>
        )}
        <span className="ml-auto text-xs text-si-dim">{ago(c.updatedAt, now)}</span>
      </div>
      {c.lane === 'blocked' && c.blockedReason && (
        <p className="text-xs text-si-muted break-words">{c.blockedReason}</p>
      )}
      {warn.map((w) => (
        <p key={w} className="flex items-center gap-1 text-xs text-si-danger">
          <CircleAlert className="size-3.5 shrink-0" aria-hidden />
          {w}
        </p>
      ))}
    </article>
  );
}

function NewCardDialog({ onClose }: { onClose: () => void }) {
  const { team } = useTeam();
  const repos = useOp(qk.repos(team.id), 'repos.list', { teamId: team.id });
  const create = useWrite('cards.create', () => [qk.cards(team.id)]);
  const [repoId, setRepoId] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const chosen = repoId || repos.data?.[0]?.id || '';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!chosen || !title.trim()) return;
    create.mutate({ teamId: team.id, repoId: chosen, title, body }, { onSuccess: onClose });
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="New card"
      description="Opens an issue in the repository; the orchestrator picks the card up from Requested."
    >
      {repos.error ? (
        <LoadError what="the repositories" query={repos} />
      ) : !repos.data ? (
        <Loading />
      ) : !repos.data.length ? (
        <Muted>
          No repositories yet.{' '}
          <Link href="/setup" className="text-primary underline underline-offset-2">
            Install the GitHub App
          </Link>{' '}
          on a repository first.
        </Muted>
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-4">
          <LabeledField id="card-repo" label="Repository">
            <NativeSelect
              id="card-repo"
              value={chosen}
              onChange={(e) => setRepoId(e.target.value)}
              className="w-full"
            >
              {repos.data.map((r) => (
                <NativeSelectOption key={r.id} value={r.id}>
                  {r.fullName}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </LabeledField>
          <LabeledField id="card-title" label="Title">
            <Input
              id="card-title"
              required
              maxLength={250}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </LabeledField>
          <LabeledField id="card-body" label="Description" hint="Becomes the issue’s body.">
            <Textarea
              id="card-body"
              rows={6}
              maxLength={20000}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </LabeledField>
          <ErrorText error={create.error} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={create.isPending || !title.trim()}>
              {create.isPending ? 'Creating…' : 'Create card'}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

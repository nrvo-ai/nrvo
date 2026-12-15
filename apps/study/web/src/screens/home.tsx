// A space's overview: what the wiki holds, what waits for a person (proposed documents, skill
// pages to approve, failing fetches and feeds, wiki problems), the topic hubs with their pages,
// and recent work summarised by day and by who did it.

import type { Space } from '@nrvo/study-server/contract';
import type { StudyKind } from '@nrvo/study-server/kinds';
import { Badge, Button, cn, Skeleton } from '@nrvo/ui';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  FileText,
  type LucideIcon,
  Rss,
  Sparkles,
  User,
  Wrench,
} from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { Link } from 'wouter';
import { dayLabel, summariseActivity } from '../activity.ts';
import {
  type OpOutput,
  qk,
  useLinkedPages,
  useLint,
  useOp,
  usePorted,
  useProposedCount,
  useWikiPages,
} from '../api.ts';
import { LoadError, Loading, plural } from '../parts.tsx';
import { KIND_ORDER, KIND_PLURAL, ScreenHeader } from '../shell.tsx';
import { EditTopicMap } from './topicMap.tsx';
import { plainSummary } from './wikiList.tsx';

type ListPage = OpOutput<'wiki.list'>['pages'][number];

export function SpaceHome({ space }: { space: Space }) {
  // The numbers and the to-do list read the wiki and the documents: left out where this server
  // does not run them yet.
  const has = usePorted();
  const full = has('wiki') && has('documents');
  return (
    <div className="flex flex-col gap-2">
      <ScreenHeader
        title={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {space.name}
            <Badge variant="outline">{space.code}</Badge>
          </span>
        }
        description={space.description || undefined}
      />
      {full && <Stats space={space} />}
      <div className="mt-6 grid gap-x-10 gap-y-8 @5xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="flex min-w-0 flex-col gap-10">
          {full && <NeedsYou space={space} />}
          <TopicHubs space={space} />
        </div>
        <RecentActivity space={space} />
      </div>
    </div>
  );
}

// ── the wiki in numbers ─────────────────────────────────────────────────────────────────────

function Stats({ space }: { space: Space }) {
  const pages = useWikiPages(space.id);
  const lint = useLint(space.id);
  const approved = useApprovedDocs(space.id);
  const sources = useOp(qk.sources(space.id), 'sources.list', { spaceId: space.id });
  const counts = lint.data?.study?.counts;
  return (
    <dl className="m-0 flex flex-wrap gap-px overflow-hidden rounded-card border border-si-line bg-si-line">
      <Stat label="Pages" value={pages.data?.length} failed={!!pages.error} href="/wiki" />
      <Stat label="Claims" value={counts?.claims} failed={!!lint.error} />
      <Stat label="Quote citations" value={counts?.docCitations} failed={!!lint.error} />
      <Stat
        label="Documents"
        value={approved.data?.total}
        failed={!!approved.error}
        href="/documents"
      />
      <Stat
        label="Sources"
        value={sources.data?.sources.length}
        failed={!!sources.error}
        href="/sources"
      />
    </dl>
  );
}

function Stat({
  label,
  value,
  failed,
  href,
}: {
  label: string;
  value: number | undefined;
  failed: boolean;
  href?: string;
}) {
  const number =
    value !== undefined ? (
      <span className="text-[1.375rem] leading-none font-semibold text-si-fg tabular-nums">
        {value.toLocaleString()}
      </span>
    ) : failed ? (
      <span className="text-sm text-si-dim">Unavailable</span>
    ) : (
      <Skeleton className="h-[1.375rem] w-12" />
    );
  return (
    <div className="flex flex-1 basis-[9rem] flex-col-reverse gap-2 bg-si-panel px-4 py-3">
      <dt className="text-sm text-si-muted">
        {href ? (
          <Link href={href} className="hover:text-si-fg">
            {label}
          </Link>
        ) : (
          label
        )}
      </dt>
      <dd className="m-0 flex h-6 items-end">{number}</dd>
    </div>
  );
}

// ── what waits for a person ─────────────────────────────────────────────────────────────────

/** The approved documents, as the Documents screen loads them (same key and input). */
const useApprovedDocs = (spaceId: string) =>
  useOp(qk.documents(spaceId, 'approved'), 'documents.list', {
    spaceId,
    status: 'approved',
    limit: 200,
  });

interface Task {
  key: string;
  icon: LucideIcon;
  title: string;
  detail: ReactNode;
  href?: string;
  action?: string;
  tone?: 'warn';
}

function NeedsYou({ space }: { space: Space }) {
  const headingId = useId();
  const proposed = useProposedCount(space.id);
  const lint = useLint(space.id);
  const approved = useApprovedDocs(space.id);
  const sources = useOp(qk.sources(space.id), 'sources.list', { spaceId: space.id });
  const manage = space.access === 'manage';

  const tasks: Task[] = [];
  const waiting = proposed.data?.total ?? 0;
  if (waiting)
    tasks.push({
      key: 'proposed',
      icon: FileText,
      title: `${plural(waiting, 'proposed document')} waiting for a decision`,
      detail: manage
        ? 'Approve what the wiki may cite; reject the rest. Agents’ triage notes say which topic each would feed.'
        : 'A space manager approves or rejects them.',
      href: '/documents',
      action: 'Review documents',
    });
  const skills = lint.data?.study?.skills ?? [];
  const toApprove = skills.filter((s) => s.approvedRevision !== s.revision);
  const ready = toApprove.filter((s) => s.approvable);
  if (toApprove.length)
    tasks.push({
      key: 'skills',
      icon: Sparkles,
      title: `${plural(toApprove.length, 'skill page')} to approve`,
      detail:
        ready.length === toApprove.length
          ? `${toApprove.map((s) => s.title).join(', ')}: ready to approve at the current revision.`
          : `${ready.length} ready to approve, ${toApprove.length - ready.length} blocked by a gate or a problem on the page.`,
      href: '/skills',
      action: 'Review skills',
    });
  const failedFetch = (approved.data?.documents ?? []).filter((d) => d.fetchError);
  if (failedFetch.length)
    tasks.push({
      key: 'fetch',
      icon: AlertTriangle,
      tone: 'warn',
      title: `${plural(failedFetch.length, 'document')} failed to fetch`,
      detail: 'Their text can’t be read or cited until a fetch works. Fetch again from Documents.',
      href: '/documents',
      action: 'See documents',
    });
  const failingFeeds = (sources.data?.sources ?? []).filter((s) => s.pollError);
  if (failingFeeds.length)
    tasks.push({
      key: 'feeds',
      icon: Rss,
      tone: 'warn',
      title: `${plural(failingFeeds.length, 'source')} failing to poll`,
      detail: failingFeeds
        .slice(0, 3)
        .map((s) => s.label ?? s.value)
        .join(', '),
      href: '/sources',
      action: 'See sources',
    });
  const c = lint.data?.counts;
  const s = lint.data?.study?.counts;
  const problems =
    c && s
      ? c.unresolvedLinks +
        c.badCitations +
        c.strayBrackets +
        s.docCitationIssues +
        s.claimIssues +
        s.longQuotes
      : 0;
  if (problems)
    tasks.push({
      key: 'lint',
      icon: Wrench,
      tone: 'warn',
      title: `${plural(problems, 'wiki problem')} for an agent to fix`,
      detail:
        'Broken links, citations whose quote moved, or claims missing a status or citation. The research-wiki skill’s lint step fixes them.',
    });

  const loading = proposed.isPending || lint.isPending || approved.isPending || sources.isPending;
  const failed = [
    proposed.error && { what: 'proposed documents', query: proposed },
    lint.error && { what: 'the wiki checks', query: lint },
    approved.error && { what: 'the documents', query: approved },
    sources.error && { what: 'the sources', query: sources },
  ].filter(Boolean) as { what: string; query: typeof lint }[];

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} className="m-0 text-lg font-semibold">
        Needs you
      </h2>
      {failed.map((f) => (
        <LoadError key={f.what} what={f.what} query={f.query} />
      ))}
      {tasks.length > 0 ? (
        <ul className="m-0 flex list-none flex-col divide-y divide-si-line overflow-hidden rounded-card border border-si-line bg-si-panel p-0">
          {tasks.map((t) => (
            <li key={t.key} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3.5">
              <t.icon
                aria-hidden
                className={cn(
                  'size-5 shrink-0 self-start',
                  t.tone === 'warn' ? 'text-si-danger' : 'text-primary',
                )}
              />
              <div className="flex min-w-0 flex-1 basis-60 flex-col gap-0.5">
                <span className="font-medium text-si-fg">{t.title}</span>
                <span className="text-sm text-si-muted">{t.detail}</span>
              </div>
              {t.href && (
                <Button
                  variant="outline"
                  size="sm"
                  nativeButton={false}
                  className="max-md:h-11 max-md:w-full"
                  render={<Link href={t.href} />}
                >
                  {t.action}
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : loading ? (
        <Loading label="Checking what waits for you…" />
      ) : failed.length === 0 ? (
        <p className="m-0 flex items-center gap-2 rounded-card border border-si-line bg-si-panel px-4 py-3.5 text-sm text-si-muted">
          <CheckCircle2 aria-hidden className="size-5 text-primary" />
          Nothing waits for you: no proposals, approvals or failures.
        </p>
      ) : null}
    </section>
  );
}

// ── topic hubs ──────────────────────────────────────────────────────────────────────────────

function TopicHubs({ space }: { space: Space }) {
  const headingId = useId();
  const wiki = usePorted()('wiki');
  const pages = useWikiPages(space.id, wiki);
  const list = pages.data ?? [];
  const byTitle = new Map(list.map((p) => [p.title.toLowerCase(), p]));
  const hub = list.find((p) => p.kind === 'hub');
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={headingId} className="m-0 text-lg font-semibold">
          Topics
        </h2>
        <div className="flex flex-wrap items-center gap-3">
          {hub && (
            <Link
              href={`/wiki/${encodeURIComponent(hub.id)}`}
              className="text-sm text-si-muted underline decoration-(--si-line-strong) underline-offset-2 hover:text-si-fg"
            >
              Open the hub page
            </Link>
          )}
          <EditTopicMap space={space} />
        </div>
      </div>
      {pages.error ? (
        <LoadError what="the wiki’s pages" query={pages} />
      ) : wiki && !pages.data ? (
        <Loading />
      ) : space.topicMap.length === 0 ? (
        <p className="m-0 text-sm text-si-muted">
          No topics yet. A space manager sets the topic map; agents write a page per topic.
        </p>
      ) : (
        <ul className="m-0 grid list-none gap-3 p-0 @3xl:grid-cols-2 @7xl:grid-cols-3">
          {space.topicMap.map((t) => (
            <li key={t} className="min-w-0">
              <TopicCard spaceId={space.id} topic={t} page={byTitle.get(t.toLowerCase())} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TopicCard({
  spaceId,
  topic,
  page,
}: {
  spaceId: string;
  topic: string;
  page: ListPage | undefined;
}) {
  // The same query the wiki index's topic filter runs.
  const linked = useLinkedPages(spaceId, page?.id ?? null);
  if (!page)
    return (
      <div className="flex h-full flex-col gap-1 rounded-card border border-dashed border-si-line px-4 py-3.5">
        <span className="font-medium text-si-muted">{topic}</span>
        <span className="text-sm text-si-dim">No page yet: agents write one per topic.</span>
      </div>
    );
  const counts = new Map<string, number>();
  for (const p of linked.data ?? []) counts.set(p.kind, (counts.get(p.kind) ?? 0) + 1);
  const shown = KIND_ORDER.filter((k) => k !== 'hub' && counts.get(k));
  return (
    <div className="flex h-full flex-col gap-2 rounded-card border border-si-line bg-si-panel px-4 py-3.5">
      <Link
        href={`/wiki/${encodeURIComponent(page.id)}`}
        className="font-semibold break-words text-si-fg underline decoration-transparent underline-offset-2 hover:decoration-(--si-line-strong)"
      >
        {topic}
      </Link>
      {page.summary && (
        <p className="m-0 line-clamp-3 text-sm text-si-muted">{plainSummary(page.summary)}</p>
      )}
      <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-sm">
        {linked.error ? (
          <span className="text-si-dim">Couldn’t count its pages.</span>
        ) : !linked.data ? (
          <Skeleton className="h-4 w-40" />
        ) : shown.length ? (
          shown.map((k) => (
            <Link
              key={k}
              href={`/wiki?topic=${encodeURIComponent(page.id)}&kind=${k}`}
              className="text-si-muted hover:text-si-fg"
            >
              <span className="text-si-fg tabular-nums">{counts.get(k)}</span>{' '}
              {(counts.get(k) === 1 ? singular(k) : KIND_PLURAL[k as StudyKind]).toLowerCase()}
            </Link>
          ))
        ) : (
          <span className="text-si-dim">No pages link here yet.</span>
        )}
      </div>
    </div>
  );
}

const singular = (k: StudyKind) => KIND_PLURAL[k].replace(/s$/, '');

// ── recent activity ─────────────────────────────────────────────────────────────────────────

function RecentActivity({ space }: { space: Space }) {
  const headingId = useId();
  const changes = useOp(qk.changes(space.id), 'changes.list', { spaceId: space.id, limit: 200 });
  const pages = useWikiPages(space.id, usePorted()('wiki'));
  const titles = new Map((pages.data ?? []).map((p) => [p.id, p.title]));
  const groups = changes.data ? summariseActivity(changes.data).slice(0, 8) : [];
  let lastDay = '';
  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-3">
      <h2 id={headingId} className="m-0 text-lg font-semibold">
        Recent activity
      </h2>
      {changes.error ? (
        <LoadError what="recent activity" query={changes} />
      ) : !changes.data ? (
        <Loading />
      ) : groups.length === 0 ? (
        <p className="m-0 text-sm text-si-muted">
          Nothing yet. Connect an agent to start reading sources.
        </p>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-4 p-0">
          {groups.map((g) => {
            const day = g.day !== lastDay ? dayLabel(g.day) : null;
            lastDay = g.day;
            const named = g.pageIds.filter((id) => titles.has(id));
            const Icon = g.agent ? Bot : User;
            return (
              <li key={`${g.day}-${g.who}`} className="flex flex-col gap-2">
                {day && (
                  <h3 className="m-0 border-b border-si-line pb-1 text-xs font-semibold tracking-wide text-si-dim uppercase">
                    {day}
                  </h3>
                )}
                <div className="flex gap-2.5 text-sm">
                  <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-si-dim" />
                  <div className="flex min-w-0 flex-col gap-1">
                    <p className="m-0">
                      <span className="font-medium text-si-fg">{g.who}</span>{' '}
                      <span className="text-si-muted">
                        {g.did.join(', ')}
                        {g.undone > 0 && ` (${g.undone} undone)`}
                      </span>
                    </p>
                    {named.length > 0 && (
                      <p className="m-0 text-si-muted">
                        {named.slice(0, 3).map((id, i) => (
                          <span key={id}>
                            {i > 0 && ', '}
                            <Link
                              href={`/wiki/${encodeURIComponent(id)}`}
                              className="text-si-fg underline decoration-(--si-line-strong) underline-offset-2 hover:text-si-accent"
                            >
                              {titles.get(id)}
                            </Link>
                          </span>
                        ))}
                        {named.length > 3 && ` and ${named.length - 3} more`}
                      </p>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

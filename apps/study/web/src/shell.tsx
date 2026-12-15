// Study's frame: a slim top bar (the space switcher and your account) and, inside a space, a
// sidebar with the space's sections, its topic hubs and its pages by kind. The document stays
// locked to the viewport (the shared theme's rule): <main> is the one scroll container, so sticky
// parts of a screen (contents lists) stick inside it.

import type { StudyKind } from '@nrvo/study-server/kinds';
import {
  Badge,
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useOptionalSidebar,
  useSidebar,
} from '@nrvo/ui';
import { Tooltip } from '@nrvo/ui/patterns';
import {
  BookOpen,
  BookText,
  ChevronDown,
  ChevronRight,
  CircleUser,
  FileText,
  LayoutDashboard,
  Library,
  type LucideIcon,
  Mic,
  Package,
  PlugZap,
  Sparkles,
} from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect, useRef } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { qk, useLint, useOp, usePorted, useProposedCount, useWikiPages } from './api.ts';

/** Plural labels for the sidebar and the index ("Practices"). */
export const KIND_PLURAL: Record<StudyKind, string> = {
  hub: 'Hubs',
  concept: 'Concepts',
  practice: 'Practices',
  pattern: 'Patterns',
  risk: 'Risks',
  decision: 'Decisions',
  source: 'Source pages',
  question: 'Questions',
  theme: 'Themes',
  skill: 'Skills',
  agent: 'Agents',
};

/** The order a reader meets the kinds: the map, the practice, then the evidence. */
export const KIND_ORDER = [
  'hub',
  'concept',
  'practice',
  'pattern',
  'decision',
  'risk',
  'question',
  'theme',
  'skill',
  'agent',
  'source',
] as const satisfies readonly StudyKind[];

/** The space a URL is in ("/s/<id>/…"), or null outside one. */
export function spaceIdOf(path: string): string | null {
  const m = /^\/s\/([^/?#]+)/.exec(path);
  return m ? decodeURIComponent(m[1]!) : null;
}

export function Shell({
  user,
  children,
}: {
  user?: { name: string; email: string };
  children: ReactNode;
}) {
  const [path] = useLocation();
  const spaceId = user ? spaceIdOf(path) : null;
  const main = useRef<HTMLElement>(null);
  // A new screen starts at its top (the scroll container outlives the routes); a #hash is the
  // screen's to scroll to.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `path` is the trigger
  useLayoutEffect(() => {
    if (!location.hash) main.current?.scrollTo({ top: 0 });
  }, [path]);
  return (
    <SidebarProvider
      storageKey="study:sidebar"
      className="h-dvh min-h-0 flex-col bg-si-bg text-si-fg"
    >
      <TopBar user={user} spaceId={spaceId} />
      <div className="flex min-h-0 w-full min-w-0 flex-1">
        {spaceId && <SpaceSidebar spaceId={spaceId} />}
        <main
          ref={main}
          id="study-main"
          className="@container relative min-h-0 min-w-0 flex-1 overflow-y-auto [overflow-x:clip] [scrollbar-gutter:stable]"
        >
          <div className="mx-auto w-full max-w-[88rem] px-4 pt-5 pb-16 md:px-8 md:pt-7">
            {children}
          </div>
        </main>
      </div>
    </SidebarProvider>
  );
}

// ── top bar ─────────────────────────────────────────────────────────────────────────────────

function TopBar({
  user,
  spaceId,
}: {
  user?: { name: string; email: string };
  spaceId: string | null;
}) {
  const sidebar = useOptionalSidebar();
  const signOut = async () => {
    await fetch('/auth/logout', { method: 'POST' });
    location.href = '/';
  };
  return (
    <header
      data-slot="study-topbar"
      className="flex h-(--topbar-h) w-full min-w-0 shrink-0 items-center gap-1 border-b border-sidebar-border bg-sidebar px-2 md:gap-2 md:px-3"
    >
      {spaceId && sidebar && (
        <Tooltip content="Toggle sidebar (Ctrl+B)">
          <SidebarTrigger
            aria-label="Toggle sidebar"
            className="size-(--h-ctl) shrink-0 max-md:size-11"
          />
        </Tooltip>
      )}
      <Link
        href="/"
        className="flex h-(--h-ctl) shrink-0 items-center gap-2 rounded-ctl px-2 font-semibold tracking-wide outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 max-md:h-11"
      >
        <BookOpen className="size-5 text-primary" aria-hidden />
        <span className={cn(spaceId && 'max-sm:sr-only')}>Study</span>
      </Link>
      {user && spaceId && (
        <>
          <ChevronRight aria-hidden className="size-3.5 shrink-0 text-si-dim" />
          <SpaceSwitcher spaceId={spaceId} />
        </>
      )}
      {user && (
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="ghost" className="gap-2 px-2 max-md:size-11 max-md:px-0" />}
            >
              <CircleUser aria-hidden />
              <span className="max-w-[16ch] truncate max-md:sr-only">{user.name}</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64 max-w-[calc(100vw-1.5rem)]">
              <DropdownMenuGroup>
                <DropdownMenuLabel className="flex flex-col gap-0.5 normal-case tracking-normal">
                  <span className="truncate text-sm font-semibold text-si-fg">{user.name}</span>
                  <span className="truncate text-xs font-normal text-si-muted">{user.email}</span>
                </DropdownMenuLabel>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem render={<Link href="/" />}>
                <Library aria-hidden />
                All spaces
              </DropdownMenuItem>
              <DropdownMenuItem render={<Link href="/tokens" />}>
                <PlugZap aria-hidden />
                Connect an agent
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={signOut}>Sign out</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </header>
  );
}

function SpaceSwitcher({ spaceId }: { spaceId: string }) {
  const spaces = useOp(qk.spaces, 'spaces.list', {});
  const space = useOp(qk.space(spaceId), 'spaces.get', { spaceId });
  const [, navigate] = useLocation();
  const name = space.data?.name ?? spaces.data?.find((s) => s.id === spaceId)?.name;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="ghost" className="min-w-0 shrink gap-2 px-2 max-md:h-11" />}
      >
        <span className="sr-only">Switch space: </span>
        <span className="min-w-0 truncate text-[15px] max-md:text-sm">{name ?? 'Space'}</span>
        {space.data && (
          <Badge variant="outline" className="max-sm:hidden">
            {space.data.code}
          </Badge>
        )}
        <ChevronDown data-icon="inline-end" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80 max-w-[calc(100vw-1.5rem)]">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Your spaces</DropdownMenuLabel>
          {spaces.error ? (
            <p className="px-2 py-1.5 text-sm text-si-muted">Couldn’t load your spaces.</p>
          ) : !spaces.data ? (
            <p className="px-2 py-1.5 text-sm text-si-muted">Loading…</p>
          ) : (
            <DropdownMenuRadioGroup
              value={spaceId}
              onValueChange={(id: string) => {
                if (id !== spaceId) navigate(`/s/${encodeURIComponent(id)}`);
              }}
            >
              {spaces.data.map((s) => (
                <DropdownMenuRadioItem key={s.id} value={s.id}>
                  <span className="min-w-0 flex-1 truncate">{s.name}</span>
                  <Badge variant="outline">{s.code}</Badge>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          )}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem render={<Link href="/" />}>
          <Library aria-hidden />
          All spaces
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ── sidebar ─────────────────────────────────────────────────────────────────────────────────

/** Centred on the row at any row height (36px desktop rows, 44px phone rows). */
const BADGE = 'top-1/2! -translate-y-1/2 tabular-nums';

function NavItem({
  href,
  icon: Icon,
  label,
  active,
  badge,
  badgeLabel,
}: {
  href: string;
  icon?: LucideIcon;
  label: string;
  active: boolean;
  badge?: number;
  /** What the badge counts, for screen readers ("54 waiting"). */
  badgeLabel?: string;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        render={<Link href={href} aria-current={active ? 'page' : undefined} />}
        className="h-9 max-md:h-11"
      >
        {Icon && <Icon aria-hidden />}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {badge !== undefined && badge > 0 && (
          <span className="sr-only">
            , {badge} {badgeLabel}
          </span>
        )}
      </SidebarMenuButton>
      {badge !== undefined && badge > 0 && (
        <SidebarMenuBadge aria-hidden className={BADGE}>
          {badge}
        </SidebarMenuBadge>
      )}
    </SidebarMenuItem>
  );
}

function SpaceSidebar({ spaceId }: { spaceId: string }) {
  const [path] = useLocation();
  const search = useSearch();
  const { isMobile, setOpenMobile } = useSidebar();
  const space = useOp(qk.space(spaceId), 'spaces.get', { spaceId });
  // Areas this server does not run yet are left out, links and queries alike.
  const has = usePorted();
  const pages = useWikiPages(spaceId, has('wiki'));
  const proposed = useProposedCount(spaceId, has('documents'));
  const lint = useLint(spaceId, has('wiki'));

  // The phone sheet closes once a link is followed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `path` and `search` are the trigger
  useEffect(() => {
    if (isMobile) setOpenMobile(false);
  }, [path, search]);

  const base = `/s/${encodeURIComponent(spaceId)}`;
  const rel = path.slice(base.length) || '/';
  const kindParam = new URLSearchParams(search).get('kind');
  const at = (section: string) => rel === section || rel.startsWith(`${section}/`);
  const pageId = /^\/wiki\/([^/]+)/.exec(rel)?.[1];

  const list = pages.data ?? [];
  const counts = new Map<string, number>();
  for (const p of list) counts.set(p.kind, (counts.get(p.kind) ?? 0) + 1);
  const byTitle = new Map(list.map((p) => [p.title.toLowerCase(), p]));
  const topics = space.data?.topicMap ?? [];
  const toApprove = (lint.data?.study?.skills ?? []).filter(
    (s) => s.approvedRevision !== s.revision,
  ).length;

  return (
    <Sidebar
      collapsible="offcanvas"
      aria-label="Space"
      className="top-(--topbar-h) h-[calc(100svh-var(--topbar-h))]"
    >
      <SidebarContent className="gap-0 py-2">
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              <NavItem
                href={base}
                icon={LayoutDashboard}
                label="Overview"
                active={rel === '/' || rel === ''}
              />
              {has('wiki') && (
                <NavItem
                  href={`${base}/wiki`}
                  icon={BookText}
                  label="Wiki"
                  active={rel === '/wiki' && !kindParam}
                />
              )}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        {(has('documents') || has('wiki')) && (
          <SidebarGroup>
            <SidebarGroupLabel>Review</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {has('documents') && (
                  <NavItem
                    href={`${base}/documents`}
                    icon={FileText}
                    label="Documents"
                    active={at('/documents')}
                    badge={proposed.data?.total}
                    badgeLabel="waiting for a decision"
                  />
                )}
                {has('wiki') && (
                  <NavItem
                    href={`${base}/skills`}
                    icon={Sparkles}
                    label="Skill approvals"
                    active={at('/skills')}
                    badge={toApprove}
                    badgeLabel="to approve"
                  />
                )}
                {has('exports') && (
                  <NavItem
                    href={`${base}/exports`}
                    icon={Package}
                    label="Exports"
                    active={at('/exports')}
                  />
                )}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}

        {topics.length > 0 && (
          <SidebarGroup>
            <SidebarGroupLabel>Topics</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {topics.map((t) => {
                  const page = byTitle.get(t.toLowerCase());
                  return page ? (
                    <NavItem
                      key={t}
                      href={`${base}/wiki/${encodeURIComponent(page.id)}`}
                      label={t}
                      active={pageId === page.id}
                    />
                  ) : (
                    <SidebarMenuItem key={t}>
                      <span className="flex h-9 items-center px-2 text-sm text-si-dim">
                        <span className="truncate">{t}</span>
                      </span>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}

        {list.length > 0 && (
          <SidebarGroup>
            <SidebarGroupLabel>Pages by kind</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {KIND_ORDER.filter((k) => counts.get(k)).map((k) => (
                  <SidebarMenuItem key={k}>
                    <SidebarMenuButton
                      isActive={rel === '/wiki' && kindParam === k}
                      render={<Link href={`${base}/wiki?kind=${k}`} />}
                      className="h-9 max-md:h-11"
                    >
                      <span className="min-w-0 flex-1 truncate">{KIND_PLURAL[k]}</span>
                    </SidebarMenuButton>
                    <SidebarMenuBadge className={cn(BADGE, 'text-si-dim')}>
                      {counts.get(k)}
                    </SidebarMenuBadge>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}

        {(has('documents') || has('recordings')) && (
          <SidebarGroup>
            <SidebarGroupLabel>Collect</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {has('documents') && (
                  <NavItem
                    href={`${base}/sources`}
                    icon={Library}
                    label="Sources"
                    active={at('/sources')}
                  />
                )}
                {has('recordings') && (
                  <NavItem
                    href={`${base}/recordings`}
                    icon={Mic}
                    label="Recordings"
                    active={at('/recordings')}
                  />
                )}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}
      </SidebarContent>
      <SidebarFooter className="border-t border-sidebar-border">
        <SidebarMenu>
          <NavItem href="/tokens" icon={PlugZap} label="Connect an agent" active={false} />
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}

/** A screen's title, what it is for and its actions. */
export function ScreenHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="mb-6 flex flex-wrap items-start gap-x-4 gap-y-2">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h1 className="m-0 text-[1.375rem] font-semibold text-balance break-words">{title}</h1>
        {description && <p className="m-0 max-w-prose text-sm text-si-muted">{description}</p>}
      </div>
      {actions}
    </header>
  );
}

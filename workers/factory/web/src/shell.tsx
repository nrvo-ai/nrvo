// Factory's frame: a slim top bar (the team switcher, the screens and your account) over one
// scrolling content region. The document stays locked to the viewport (the shared theme's rule):
// <main> is the one scroll container. The team the screens show is chosen here and remembered.

import type { TeamSummary } from '@nrvo/factory/contract';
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
} from '@nrvo/ui';
import { useTextPrompt } from '@nrvo/ui/patterns';
import {
  ChevronDown,
  CircleUser,
  Factory,
  Inbox,
  KanbanSquare,
  type LucideIcon,
  Plus,
  Settings,
} from 'lucide-react';
import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Link, useLocation } from 'wouter';
import { resetAnalytics } from './analytics.ts';
import { LIVE, qk, useOp, useWrite } from './api.ts';

const TEAM_KEY = 'factory:team';

interface TeamState {
  teams: TeamSummary[];
  team: TeamSummary;
  setTeamId: (teamId: string) => void;
}

const TeamContext = createContext<TeamState | null>(null);

/** The team the screens show (inside `TeamProvider`, once the teams are loaded). */
export function useTeam(): TeamState {
  const t = useContext(TeamContext);
  if (!t) throw new Error('useTeam outside TeamProvider');
  return t;
}

/** Owners and admins decide held messages and install the GitHub App. */
export const canManage = (team: TeamSummary) => team.role === 'owner' || team.role === 'admin';

/**
 * Loads your teams and picks one: the one you chose last, else your first shared team, else your
 * personal one. `fallback` renders while the teams load or fail.
 */
export function TeamProvider({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback: (q: ReturnType<typeof useTeams>) => ReactNode;
}) {
  const teams = useTeams();
  const [chosen, setChosen] = useState(() => localStorage.getItem(TEAM_KEY));
  const list = teams.data ?? [];
  const team =
    list.find((t) => t.id === chosen) ?? list.find((t) => !t.personal) ?? list[0] ?? null;
  if (!team) return <>{fallback(teams)}</>;
  const setTeamId = (teamId: string) => {
    localStorage.setItem(TEAM_KEY, teamId);
    setChosen(teamId);
  };
  return (
    <TeamContext.Provider value={{ teams: list, team, setTeamId }}>{children}</TeamContext.Provider>
  );
}

const useTeams = () => useOp(qk.teams, 'teams.list', {});

export function Shell({
  user,
  children,
}: {
  user?: { name: string; email: string };
  children: ReactNode;
}) {
  const [path] = useLocation();
  const main = useRef<HTMLElement>(null);
  // A new screen starts at its top (the scroll container outlives the routes).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `path` is the trigger
  useLayoutEffect(() => {
    main.current?.scrollTo({ top: 0 });
  }, [path]);
  return (
    <div className="flex h-dvh min-h-0 flex-col bg-si-bg text-si-fg">
      <TopBar user={user} />
      <main
        ref={main}
        id="factory-main"
        className="@container relative min-h-0 min-w-0 flex-1 overflow-y-auto [overflow-x:clip] [scrollbar-gutter:stable]"
      >
        <div className="mx-auto w-full max-w-[100rem] px-4 pt-5 pb-16 md:px-8 md:pt-7">
          {children}
        </div>
      </main>
    </div>
  );
}

// ── top bar ─────────────────────────────────────────────────────────────────────────────────

function TopBar({ user }: { user?: { name: string; email: string } }) {
  const signOut = async () => {
    await fetch('/auth/logout', { method: 'POST' });
    await resetAnalytics();
    location.href = '/';
  };
  const team = useContext(TeamContext);
  return (
    <header
      data-slot="factory-topbar"
      className="flex h-(--topbar-h) w-full min-w-0 shrink-0 items-center gap-1 border-b border-sidebar-border bg-sidebar px-2 md:gap-2 md:px-3"
    >
      <Link
        href="/"
        className="flex h-(--h-ctl) shrink-0 items-center gap-2 rounded-ctl px-2 font-semibold tracking-wide outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 max-md:h-11"
      >
        <Factory className="size-5 text-primary" aria-hidden />
        <span className={cn(team && 'max-sm:sr-only')}>Factory</span>
      </Link>
      {team && (
        <>
          <TeamSwitcher />
          <nav aria-label="Screens" className="flex min-w-0 items-center gap-0.5">
            <NavLink href="/" icon={KanbanSquare} label="Board" />
            <NavLink href="/held" icon={Inbox} label="Held" badge={<HeldCount />} />
            <NavLink href="/setup" icon={Settings} label="Setup" />
          </nav>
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
              <DropdownMenuItem onClick={signOut}>Sign out</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </header>
  );
}

function NavLink({
  href,
  icon: Icon,
  label,
  badge,
}: {
  href: string;
  icon: LucideIcon;
  label: string;
  badge?: ReactNode;
}) {
  const [path] = useLocation();
  const active = path === href;
  return (
    <Button
      variant="ghost"
      className={cn('gap-1.5 px-2 max-md:h-11', active && 'bg-accent text-accent-foreground')}
      render={<Link href={href} aria-current={active ? 'page' : undefined} />}
    >
      <Icon aria-hidden />
      <span className="max-md:sr-only">{label}</span>
      {badge}
    </Button>
  );
}

/** How many messages wait in the hold queue (shown on the Held tab). */
function HeldCount() {
  const { team } = useTeam();
  const held = useOp(
    [...qk.messages(team.id), 'held'],
    'messages.list',
    { teamId: team.id, states: ['held'] },
    LIVE,
  );
  const n = held.data?.length ?? 0;
  if (!n) return null;
  return (
    <Badge variant="secondary" className="tabular-nums">
      {n}
      <span className="sr-only"> held</span>
    </Badge>
  );
}

function TeamSwitcher() {
  const { teams, team, setTeamId } = useTeam();
  const { requestText, promptElement } = useTextPrompt();
  const create = useWrite('teams.create', () => [qk.teams]);
  const newTeam = async () => {
    const name = await requestText({
      title: 'New team',
      label: 'Team name',
      placeholder: 'e.g. Platform',
      submitLabel: 'Create team',
    });
    if (!name?.trim()) return;
    create.mutate({ name }, { onSuccess: (t) => setTeamId(t.id) });
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button variant="ghost" className="min-w-0 shrink gap-2 px-2 max-md:h-11" />}
        >
          <span className="sr-only">Switch team: </span>
          <span className="min-w-0 truncate text-[15px] max-md:max-w-[9ch] max-md:text-sm">
            {teamLabel(team)}
          </span>
          <ChevronDown data-icon="inline-end" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72 max-w-[calc(100vw-1.5rem)]">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Your teams</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={team.id} onValueChange={(id: string) => setTeamId(id)}>
              {teams.map((t) => (
                <DropdownMenuRadioItem key={t.id} value={t.id}>
                  <span className="min-w-0 flex-1 truncate">{teamLabel(t)}</span>
                  <Badge variant="outline">{t.role}</Badge>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={newTeam}>
            <Plus aria-hidden />
            New team…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {promptElement}
    </>
  );
}

const teamLabel = (t: TeamSummary) => (t.personal ? 'Personal' : t.name);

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

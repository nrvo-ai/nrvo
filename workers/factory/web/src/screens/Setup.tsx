// Setup: connect the GitHub App to the team (the install returns here with ?installed= or
// ?error=), see the installations and their repositories, the orchestrator's status and how to
// start one, the team's members and invites, and personal access tokens for agents.

import type { TeamDetail } from '@nrvo/factory/contract';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Input,
  NativeSelect,
  NativeSelectOption,
} from '@nrvo/ui';
import { useConfirm } from '@nrvo/ui/patterns';
import { CircleAlert, CircleCheck } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { useSearch } from 'wouter';
import { LIVE, qk, rpc, useOp, useWrite } from '../api.ts';
import {
  ageMs,
  ago,
  ErrorText,
  LabeledField,
  LoadError,
  Loading,
  Muted,
  ORCHESTRATOR_STALE_MS,
  Section,
  useDocumentTitle,
  useNow,
  when,
} from '../parts.tsx';
import { canManage, ScreenHeader, useTeam } from '../shell.tsx';

/** What GitHub's install redirect (GET /github/setup) reports back in `?error=`. */
const INSTALL_ERRORS: Record<string, string> = {
  expired: 'The install link expired or was already used. Start the install again.',
  signin:
    'Finish the install signed in as the person who started it, and an owner or admin of the team.',
  not_admin: 'Only an administrator of the GitHub account can connect its installation.',
  claimed: 'This installation already belongs to another team.',
  github: 'GitHub could not be reached to check the installation. Try again in a moment.',
  none_to_connect:
    'No installation you administer is waiting to be connected. Install the GitHub App first.',
  already_connected:
    'This team already has the installation you administer. Nothing else to connect.',
  account: "Factory doesn't accept installations on this GitHub account.",
};

export function Setup() {
  useDocumentTitle('Setup');
  const params = new URLSearchParams(useSearch());
  const error = params.get('error');
  const installed = params.get('installed');
  // Several installations could be connected: the accounts to choose from (GitHub logins).
  const choose = (params.get('choose') ?? '').split(',').filter(Boolean);
  return (
    <div className="flex max-w-3xl flex-col gap-8">
      <ScreenHeader
        title="Setup"
        description="Connect your repositories, start an orchestrator and give agents a token."
      />
      {installed && (
        <Alert role="status">
          <CircleCheck aria-hidden />
          <AlertTitle>GitHub App installed</AlertTitle>
          <AlertDescription>
            Its repositories are connected to this team. New issues that mention @agent become
            cards.
          </AlertDescription>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive" role="alert">
          <CircleAlert aria-hidden />
          <AlertTitle>The install was not connected</AlertTitle>
          <AlertDescription>
            {INSTALL_ERRORS[error] ?? 'Something went wrong. Start the install again.'}
          </AlertDescription>
        </Alert>
      )}
      <GitHubSection choose={choose} />
      <OrchestratorSection />
      <MembersSection />
      <TokensSection />
    </div>
  );
}

function GitHubSection({ choose }: { choose: string[] }) {
  const { team } = useTeam();
  const installs = useOp(qk.installations(team.id), 'installations.list', { teamId: team.id });
  const protection = useOp(qk.repoProtection(team.id), 'repos.protection', { teamId: team.id });
  const protectionOf = (id: string) => protection.data?.find((p) => p.repoId === id);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<unknown>(null);
  /** Off to GitHub: install the App, or sign in to connect an installation (of `accountLogin`). */
  const go = async (way: 'install' | 'connect', accountLogin?: string) => {
    setStarting(true);
    setStartError(null);
    try {
      const url =
        way === 'install'
          ? (await rpc('installations.start', { teamId: team.id })).installUrl
          : (await rpc('installations.connect', { teamId: team.id, accountLogin })).connectUrl;
      location.assign(url);
    } catch (e) {
      setStartError(e);
      setStarting(false);
    }
  };
  return (
    <Section title="GitHub App">
      <Muted>
        The Factory GitHub App sends the board its repositories’ issues, pull requests and comments,
        and gives leads short-lived tokens for their own repository.
      </Muted>
      {canManage(team) ? (
        <div className="flex flex-col items-start gap-2">
          {choose.length > 0 && (
            <Alert role="status">
              <AlertTitle>Choose the account to connect</AlertTitle>
              <AlertDescription>
                <div className="mt-2 flex flex-wrap gap-2">
                  {choose.map((login) => (
                    <Button
                      key={login}
                      variant="outline"
                      onClick={() => go('connect', login)}
                      disabled={starting}
                    >
                      Connect {login}
                    </Button>
                  ))}
                </div>
              </AlertDescription>
            </Alert>
          )}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => go('install')} disabled={starting}>
              {starting ? 'Opening GitHub…' : 'Install the GitHub App'}
            </Button>
            <Button variant="outline" onClick={() => go('connect')} disabled={starting}>
              Connect an existing installation
            </Button>
          </div>
          <ErrorText error={startError} />
          <p className="text-sm text-si-dim">
            Already installed on that account? Choose Connect an existing installation.
          </p>
        </div>
      ) : (
        <Muted>An owner or admin of the team installs the GitHub App.</Muted>
      )}
      {installs.error ? (
        <LoadError what="the installations" query={installs} />
      ) : !installs.data ? (
        <Loading />
      ) : installs.data.length ? (
        <>
          <Muted>Leads get GitHub tokens only for protected repositories.</Muted>
          {protection.error ? (
            <ErrorText error={protection.error} />
          ) : (
            !protection.data && <Loading label="Checking protection…" />
          )}
          <ul className="flex flex-col gap-3">
            {installs.data.map((i) => (
              <li key={i.id} className="rounded-card border border-si-line bg-si-panel p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{i.accountLogin}</span>
                  <Badge variant="outline">
                    {i.accountType === 'Organization' ? 'organization' : 'user'}
                  </Badge>
                  {i.suspended && <Badge variant="destructive">suspended</Badge>}
                </div>
                {i.repos.length ? (
                  <ul className="mt-2 flex flex-col gap-1 text-sm">
                    {i.repos.map((r) => {
                      const p = protectionOf(r.id);
                      return (
                        <li key={r.id} className="break-all text-si-muted">
                          <span className="mr-2">{r.fullName}</span>
                          {p &&
                            (p.protected ? (
                              <Badge variant="outline">protected</Badge>
                            ) : (
                              <>
                                <Badge variant={p.unknown ? 'secondary' : 'destructive'}>
                                  {p.unknown ? 'unknown' : 'unprotected'}
                                </Badge>
                                <Muted>
                                  {p.unknown
                                    ? `Factory could not confirm it is protected (${p.reason}); leads get no token until it can.`
                                    : p.reason}
                                </Muted>
                              </>
                            ))}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="mt-2 text-sm text-si-dim">No repositories selected.</p>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <Muted>No installation yet.</Muted>
      )}
    </Section>
  );
}

function OrchestratorSection() {
  const { team } = useTeam();
  const now = useNow();
  const status = useOp(qk.orchestrator(team.id), 'orchestrator.status', { teamId: team.id }, LIVE);
  const o = status.data;
  const online = o ? ageMs(o.lastSeenAt, now) <= ORCHESTRATOR_STALE_MS : false;
  return (
    <Section title="Orchestrator">
      {status.error ? (
        <LoadError what="the orchestrator’s status" query={status} />
      ) : o === undefined ? (
        <Loading />
      ) : o ? (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant={online ? 'default' : 'destructive'}>
            {online ? 'online' : 'offline'}
          </Badge>
          <span>
            On <span className="font-medium">{o.host}</span>, last seen{' '}
            {o.lastSeenAt ? ago(o.lastSeenAt, now) : 'never'}.
          </span>
        </p>
      ) : (
        <Muted>No orchestrator is registered for this team.</Muted>
      )}
      <Muted>
        Start one on the machine that will run the leads: open Claude Code with the agent-factory
        plugin and let it register as this team’s orchestrator. Starting a new one replaces the old.
      </Muted>
      <pre className="overflow-x-auto rounded-ctl border border-si-line bg-si-panel p-3 text-[0.8125rem]">
        <code>claude # with the agent-factory plugin installed</code>
      </pre>
    </Section>
  );
}

type InviteRole = 'admin' | 'member';

/** The team's members and pending invites; owners and admins invite, change roles and remove. */
function MembersSection() {
  const { team } = useTeam();
  const detail = useOp(qk.team(team.id), 'teams.get', { teamId: team.id });
  const me = useOp(qk.me, 'me.get', {});
  const after = () => [qk.team(team.id)];
  // Each control changes one person through teams.members, so each keeps its own pending state.
  const invite = useWrite('teams.members', after);
  const revokeInvite = useWrite('teams.members', after);
  const setRole = useWrite('teams.members', after);
  const remove = useWrite('teams.members', after);
  const { confirm, confirmElement } = useConfirm();
  const [email, setEmail] = useState('');
  const [role, setRoleChoice] = useState<InviteRole>('member');
  const manager = canManage(team);
  const selfId = me.data?.user.id;

  if (team.personal)
    return (
      <Section title="Members">
        <Muted>
          This is your personal team. Create a team from the team menu to work with others.
        </Muted>
      </Section>
    );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    invite.mutate({ teamId: team.id, set: [{ email, role }] }, { onSuccess: () => setEmail('') });
  };
  const askRemove = async (m: TeamDetail['members'][number]) => {
    const ok = await confirm({
      title: `Remove ${m.name} from ${team.name}?`,
      message: 'They lose access to the team’s board at once.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (ok) remove.mutate({ teamId: team.id, set: [{ userId: m.userId, role: null }] });
  };
  const rowError = revokeInvite.error ?? setRole.error ?? remove.error;

  return (
    <Section title="Members">
      {manager ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={submit}>
          <LabeledField
            id="invite-email"
            label="Invite by email"
            className="min-w-0 flex-1 basis-60"
          >
            <Input
              id="invite-email"
              type="email"
              placeholder="name@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </LabeledField>
          <LabeledField id="invite-role" label="Role">
            <NativeSelect
              id="invite-role"
              value={role}
              onChange={(e) => setRoleChoice(e.target.value as InviteRole)}
            >
              <NativeSelectOption value="member">Member</NativeSelectOption>
              <NativeSelectOption value="admin">Admin</NativeSelectOption>
            </NativeSelect>
          </LabeledField>
          <Button type="submit" disabled={invite.isPending || !email.trim()}>
            {invite.isPending ? 'Inviting…' : 'Invite'}
          </Button>
        </form>
      ) : (
        <Muted>Owners and admins invite people and change roles.</Muted>
      )}
      <ErrorText error={invite.error} />
      {detail.error ? (
        <LoadError what="the members" query={detail} />
      ) : !detail.data ? (
        <Loading />
      ) : (
        <ul className="flex flex-col gap-2 text-sm" aria-label={`${team.name} members`}>
          {detail.data.members.map((m) => {
            // An admin changes or removes members; only the owner changes or removes admins.
            const editable =
              manager &&
              m.role !== 'owner' &&
              (team.role === 'owner' || m.role === 'member' || m.userId === selfId);
            return (
              <li
                key={m.userId}
                className="flex flex-wrap items-center gap-3 border-b border-si-line pb-2"
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="break-words font-medium">
                    {m.name}
                    {m.userId === selfId && <span className="text-si-muted"> (you)</span>}
                  </span>
                  {m.email && <span className="break-all text-si-muted">{m.email}</span>}
                </span>
                {editable ? (
                  <NativeSelect
                    aria-label={`Role of ${m.name}`}
                    value={m.role}
                    disabled={setRole.isPending}
                    onChange={(e) =>
                      setRole.mutate({
                        teamId: team.id,
                        set: [{ userId: m.userId, role: e.target.value as InviteRole }],
                      })
                    }
                  >
                    <NativeSelectOption value="member">Member</NativeSelectOption>
                    <NativeSelectOption value="admin">Admin</NativeSelectOption>
                  </NativeSelect>
                ) : (
                  <Badge variant="outline">{m.role}</Badge>
                )}
                {editable && m.userId !== selfId && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={remove.isPending}
                    aria-label={`Remove ${m.name}`}
                    onClick={() => askRemove(m)}
                  >
                    Remove
                  </Button>
                )}
              </li>
            );
          })}
          {detail.data.invites.map((i) => (
            <li
              key={i.email}
              className="flex flex-wrap items-center gap-3 border-b border-si-line pb-2"
            >
              <span className="min-w-0 flex-1 break-all">{i.email}</span>
              <Badge variant="secondary">invited · {i.role}</Badge>
              {manager && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={revokeInvite.isPending}
                  aria-label={`Cancel the invite for ${i.email}`}
                  onClick={() =>
                    revokeInvite.mutate({ teamId: team.id, set: [{ email: i.email, role: null }] })
                  }
                >
                  Cancel invite
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <ErrorText error={rowError} />
      {confirmElement}
    </Section>
  );
}

function TokensSection() {
  const tokens = useOp(qk.tokens, 'tokens.list', {});
  const create = useWrite('tokens.create', () => [qk.tokens]);
  const revoke = useWrite('tokens.revoke', () => [qk.tokens]);
  const { confirm, confirmElement } = useConfirm();
  const [name, setName] = useState('');
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const mcpUrl = `${location.origin}/mcp`;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    create.mutate(
      { name },
      {
        onSuccess: (r) => {
          setSecret(r.token);
          setCopied(false);
          setName('');
        },
      },
    );
  };
  const copy = async () => {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const askRevoke = async (t: { id: string; name: string }) => {
    const ok = await confirm({
      title: `Revoke “${t.name}”?`,
      message: 'Agents using this token lose access at once. This cannot be undone.',
      confirmLabel: 'Revoke',
      danger: true,
    });
    if (ok) revoke.mutate({ tokenId: t.id });
  };

  return (
    <Section title="Personal access tokens">
      <Muted>
        Agents reach Factory over MCP at <code className="break-all">{mcpUrl}</code> with a personal
        access token as the bearer token (claude mcp add --transport http factory {mcpUrl} --header
        "Authorization: Bearer &lt;token&gt;").
      </Muted>
      <form className="flex flex-wrap items-end gap-2" onSubmit={submit}>
        <LabeledField id="token-name" label="Token name" className="min-w-0 flex-1 basis-60">
          <Input
            id="token-name"
            placeholder="e.g. Orchestrator on my workstation"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </LabeledField>
        <Button type="submit" disabled={create.isPending}>
          {create.isPending ? 'Creating…' : 'Create token'}
        </Button>
      </form>
      <ErrorText error={create.error} />
      {secret && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 rounded-md border border-primary p-3 text-sm"
        >
          <span>Copy it now; it is not shown again:</span>
          <code className="min-w-0 flex-1 break-all">{secret}</code>
          <Button size="sm" variant="outline" onClick={copy}>
            {copied ? 'Copied' : 'Copy'}
          </Button>
        </div>
      )}
      {tokens.error ? (
        <LoadError what="your tokens" query={tokens} />
      ) : !tokens.data ? (
        <Loading />
      ) : tokens.data.length ? (
        <ul className="flex flex-col gap-2 text-sm">
          {tokens.data.map((t) => (
            <li key={t.id} className="flex items-center gap-3 border-b border-si-line pb-2">
              <span className="min-w-0 flex-1 break-words">{t.name}</span>
              <span className="text-si-muted">
                {t.lastUsedAt ? `used ${when(t.lastUsedAt)}` : 'never used'}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={revoke.isPending}
                aria-label={`Revoke ${t.name}`}
                onClick={() => askRevoke(t)}
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <Muted>No tokens yet.</Muted>
      )}
      <ErrorText error={revoke.error} />
      {confirmElement}
    </Section>
  );
}

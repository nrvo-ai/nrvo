// Export pushes. A space with a GitHub repository (owner/repo + installation id) pushes through
// the Study GitHub App: a JWT signed with the App's private key buys a one-hour installation
// token, which git receives as an http.extraHeader through GIT_CONFIG_* environment variables —
// never on the command line, in a remote URL or in a file. A space without one exports to a
// local bare repository under STUDY_EXPORT_DIR (the dev default).

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { appJwt } from '@nrvo/host-node';
import { badRequest, db, unavailable } from '@nrvo/kernel-pg';
import { type ExportRelease, gitPushExport } from '@nrvo/knowledge';
import { eq } from 'drizzle-orm';
import { env, githubConfigured } from './env.ts';
import { spaces } from './schema.ts';

const run = promisify(execFile);

/** Agents can read job errors: details go to the server log, the job gets this. */
const NOT_SET_UP =
  'The GitHub App is not configured correctly on this server (see the server log).';

function appKey(): string {
  try {
    return readFileSync(env.github.privateKeyPath!, 'utf8');
  } catch (e) {
    console.error('github app: cannot read the private key', e);
    throw unavailable(NOT_SET_UP);
  }
}

/**
 * The export owner of `repo` must be on the operator's allowlist (STUDY_EXPORT_OWNERS) and the
 * installation must belong to that owner: a space cannot borrow another account's installation.
 */
export async function checkInstallation(
  installationId: string,
  repo: string,
  fetchImpl: typeof fetch = fetch,
  jwt: () => string = () => appJwt(env.github.appId!, appKey()),
): Promise<void> {
  const owner = repo.split('/')[0]!.toLowerCase();
  if (!env.github.exportOwners.includes(owner))
    throw badRequest(
      `Exports to ${owner} are not allowed on this server (the operator lists allowed owners in STUDY_EXPORT_OWNERS).`,
    );
  const res = await fetchImpl(
    `${env.github.apiUrl}/app/installations/${encodeURIComponent(installationId)}`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${jwt()}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    },
  );
  if (!res.ok) {
    console.error(`github app: installation ${installationId} lookup failed (${res.status})`);
    throw badRequest('That GitHub App installation was not found for this App.');
  }
  const body = (await res.json()) as { account?: { login?: string } };
  if (body.account?.login?.toLowerCase() !== owner)
    throw badRequest(`That installation does not belong to ${owner}.`);
}

/**
 * spaces.update's save-time check of a GitHub export target: the server must have the App, and
 * the owner and installation must pass checkInstallation (the same check every export runs).
 */
export async function checkExportTarget(
  installationId: string,
  repo: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!githubConfigured())
    throw unavailable(
      'This server has no GitHub App configured (the operator sets GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_PATH and STUDY_EXPORT_OWNERS): exports can only go to the local repository.',
    );
  await checkInstallation(installationId, repo, fetchImpl);
}

/** A one-hour installation access token, limited to `repo` and contents: write. */
export async function installationToken(
  installationId: string,
  repo: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (!githubConfigured()) throw unavailable(NOT_SET_UP);
  await checkInstallation(installationId, repo, fetchImpl);
  const key = appKey();
  const res = await fetchImpl(
    `${env.github.apiUrl}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${appJwt(env.github.appId!, key)}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({
        repositories: [repo.split('/')[1]],
        permissions: { contents: 'write' },
      }),
    },
  );
  if (!res.ok) {
    console.error(`github app: token for installation ${installationId} refused (${res.status})`);
    throw unavailable(
      `GitHub refused an installation token for ${repo}: is the App installed on it?`,
    );
  }
  const { token } = (await res.json()) as { token?: string };
  if (!token) throw unavailable('GitHub returned no installation token.');
  return token;
}

/** git config entries, as environment, that send the token as basic auth to github.com only. */
export function tokenEnv(token: string): Record<string, string> {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

/** The local bare repository a space exports to when it has no GitHub repository. */
export async function localExportRemote(spaceId: string): Promise<string> {
  if (!/^[A-Za-z0-9_-]+$/.test(spaceId)) throw badRequest('Bad space id.');
  const dir = join(env.exportDir, `${spaceId}.git`);
  if (!existsSync(dir)) {
    mkdirSync(env.exportDir, { recursive: true });
    await run('git', ['init', '-q', '--bare', dir], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
  }
  return dir;
}

const author = { name: 'Study export', email: 'study-export@users.noreply.github.com' };

/** The host's pushExport: GitHub when the space has a repository, else the local bare repo. */
export async function pushExportFor(spaceId: string, release: ExportRelease) {
  const [space] = await db.select().from(spaces).where(eq(spaces.id, spaceId));
  if (!space) throw badRequest('Space not found.');
  if (space.exportRepo) {
    if (!space.exportInstallationId)
      throw badRequest('Set the GitHub App installation id for this space before exporting.');
    const repo = space.exportRepo;
    const installationId = space.exportInstallationId;
    return gitPushExport({
      remote: `https://github.com/${repo}.git`,
      author,
      env: async () => tokenEnv(await installationToken(installationId, repo)),
    })(spaceId, release);
  }
  return gitPushExport({ remote: await localExportRemote(spaceId), author })(spaceId, release);
}

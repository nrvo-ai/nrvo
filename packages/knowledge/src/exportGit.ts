// A reference KnowledgeHost.pushExport: push an exported plugin tree to a git remote as a new
// branch `release/<version>` (one commit, no parent) plus the tag `v<version>`. It never
// force-pushes and never touches any other branch: an existing release branch or tag fails with
// conflict. The Study variant's GitHub App version does the same through the GitHub API; this one
// serves tests and self-hosters with a plain remote (a local bare repository, or an SSH/HTTPS
// remote the process can already push to).

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { promisify } from 'node:util';
import { badRequest, conflict } from '@nrvo/kernel-pg';
import type { ExportPushResult, ExportRelease } from './host.ts';

const run = promisify(execFile);
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * A file path safe to write under the tree root: relative, no `..`, no `.git` segment, and no
 * segment starting with `.` other than `.claude-plugin` (no dotfiles: .gitattributes, .github…).
 */
export function safeExportPath(path: string): string {
  const p = normalize(path).replace(/\\/g, '/');
  const segments = p.split('/');
  const bad =
    !p ||
    p.startsWith('/') ||
    segments.some(
      (s) =>
        !s ||
        s === '..' ||
        s === '.' ||
        s.toLowerCase() === '.git' ||
        (s.startsWith('.') && s !== '.claude-plugin'),
    );
  if (bad) throw badRequest(`Unsafe export path: ${path}`);
  return p;
}

export interface GitExportOptions {
  /** The remote to push to (`git push <remote>`): a path to a bare repository or a URL. */
  remote: string;
  /** Commit author (default "AutoLogger export"). */
  author?: { name: string; email: string };
  /**
   * Extra environment for git, resolved per push (e.g. `GIT_CONFIG_COUNT`/`KEY_0`/`VALUE_0` for
   * an `http.extraHeader` carrying a short-lived token, so the token never reaches the command
   * line or a config file).
   */
  env?: () => Promise<Record<string, string>> | Record<string, string>;
}

/** pushExport for a variant whose spaces all export to one remote (tests, self-hosting). */
export function gitPushExport(opts: GitExportOptions) {
  return async (_spaceId: string, release: ExportRelease): Promise<ExportPushResult> => {
    if (!SEMVER.test(release.version)) throw badRequest('version must be semver, e.g. 1.4.0');
    const extraEnv = opts.env ? await opts.env() : {};
    const branch = `release/${release.version}`;
    const tag = `v${release.version}`;
    // No user or system config, no hooks, no signing: the push does only what is written here.
    const git = (cwd: string, ...args: string[]) =>
      run(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'tag.gpgsign=false',
          ...args,
        ],
        {
          cwd,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            ...extraEnv,
          },
        },
      );
    const dir = await mkdtemp(join(tmpdir(), 'kexport-'));
    try {
      await git(dir, 'init', '-q');
      const existing = await git(
        dir,
        'ls-remote',
        opts.remote,
        `refs/heads/${branch}`,
        `refs/tags/${tag}`,
      );
      if (existing.stdout.trim())
        throw conflict(`Release ${release.version} already exists (${branch} or ${tag}).`);
      await git(dir, 'checkout', '-q', '-b', branch);
      for (const f of release.files) {
        const path = join(dir, safeExportPath(f.path));
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, f.content, 'utf8');
      }
      await git(dir, 'add', '-A');
      const who = opts.author ?? { name: 'AutoLogger export', email: 'export@autologger.invalid' };
      await git(
        dir,
        '-c',
        `user.name=${who.name}`,
        '-c',
        `user.email=${who.email}`,
        'commit',
        '-q',
        '-m',
        release.message,
      );
      await git(dir, 'tag', tag);
      // Explicit refspecs, no --force: the push fails rather than overwrite anything.
      await git(
        dir,
        'push',
        '-q',
        opts.remote,
        `refs/heads/${branch}:refs/heads/${branch}`,
        `refs/tags/${tag}:refs/tags/${tag}`,
      );
      const commit = (await git(dir, 'rev-parse', 'HEAD')).stdout.trim();
      return { branch, tag, commit };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

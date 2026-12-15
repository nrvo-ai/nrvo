// The lead's repo-scoped GitHub token: fetched from Factory, cached per worktree.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { agentRef, loadCredentials, readAgent } from './agent.mjs';
import { FactoryError, rpc } from './rpc.mjs';

export const REFRESH_MARGIN_MS = 10 * 60 * 1000;

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

function readCache(file, now) {
  try {
    const c = JSON.parse(readFileSync(file, 'utf8'));
    const exp = Date.parse(c.expiresAt);
    if (
      typeof c.token === 'string' &&
      c.token &&
      typeof c.repoFullName === 'string' &&
      exp - now > REFRESH_MARGIN_MS
    ) {
      return { token: c.token, expiresAt: c.expiresAt, repoFullName: c.repoFullName };
    }
  } catch {
    // Missing or unreadable cache: mint a new token.
  }
  return null;
}

// Atomic: written 0600 to a sibling file, then renamed over the cache.
function writeCache(file, value) {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // Nothing to clean up.
    }
    throw e;
  }
}

// { token, expiresAt, repoFullName }. Throws a FactoryError, e.g. not_found for a parked or
// retired lead.
export async function leadToken({ worktree, dataDir, now = Date.now(), rpcImpl = rpc }) {
  const root = git(worktree, 'rev-parse', '--show-toplevel');
  const gitDir = resolve(root, git(root, 'rev-parse', '--git-dir'));
  const cacheFile = join(gitDir, 'agent-factory-token');
  const cached = readCache(cacheFile, now);
  if (cached) return cached;

  const agent = readAgent(root);
  if (!agent || agent.role !== 'lead')
    throw new FactoryError('unauthenticated', 'No lead identity in this worktree');
  const creds = loadCredentials(dataDir);
  if (!creds) throw new FactoryError('unauthenticated', 'No Factory credentials saved');
  const { token, expiresAt, repoFullName } = await rpcImpl(creds, 'github.token', {
    lead: agentRef(agent),
  });
  const value = { token, expiresAt, repoFullName };
  writeCache(cacheFile, value);
  return value;
}

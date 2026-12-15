// The factory program's own Factory credentials: <DATA>/credentials.json (0600, folder 0700), the
// format loadCredentials reads, so the launcher and the leads' git credential helpers read them too.
// First run (or `login`): FACTORY_URL and FACTORY_TOKEN from the environment, else asked on the
// terminal (the token without echo); checked with me.get before they are saved. The token is never
// printed, and never part of an error message.

import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadCredentials, normalizeFactoryUrl } from './agent.mjs';
import { rpc } from './rpc.mjs';
import { writeAtomic } from './settings.mjs';

export const RUNNER_DATA = '~/.agent-factory/runner';

export const runnerDataDir = (home) => join(home, '.agent-factory', 'runner');

// A problem the person fixes (setup, flags, credentials): the command exits 2 with its message.
export class SetupError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SetupError';
  }
}

// ask(question, { secret }) returns the answer, or null when there is no terminal to ask on.
export async function ensureCredentials({ dataDir, env, ask, rpcImpl = rpc, force = false }) {
  if (!force) {
    const saved = loadCredentials(dataDir);
    if (saved) return saved;
  }
  let url = env.FACTORY_URL;
  let token = env.FACTORY_TOKEN;
  if (!url || !token) {
    url = url || (await ask('Factory URL (e.g. https://factory.example): '));
    token = token || (await ask('Factory personal access token: ', { secret: true }));
  }
  if (!url || !token) {
    throw new SetupError(
      'No Factory credentials: set FACTORY_URL and FACTORY_TOKEN (a Factory personal access token), or run this in a terminal to be asked.',
    );
  }
  const creds = {
    factoryUrl: normalizeFactoryUrl(String(url).trim()),
    token: String(token).trim(),
  };
  try {
    await rpcImpl(creds, 'me.get');
  } catch (e) {
    // e.code and Factory's message only: neither carries the token.
    if (e?.code === 'unavailable')
      throw new SetupError(`Cannot reach Factory at ${creds.factoryUrl}: check the URL.`);
    throw new SetupError(
      `Factory did not accept these credentials (${e?.code ?? 'error'}): check the URL and the token.`,
    );
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  writeAtomic(join(dataDir, 'credentials.json'), JSON.stringify(creds));
  return creds;
}

// Registers this folder as its team's orchestrator, or keeps the saved registration, and writes
// the orchestrator's state file. The key never reaches the model: it goes from Factory to the
// file, and is never printed.
//   node orchestrator-register.mjs --data-dir <dir> <orchestratorDir> --team <teamId> [--host <h>]
// If the state file holds an id and key for the same team that answer `orchestrator.heartbeat`,
// they are kept. Otherwise `orchestrator.register` (which retires any other orchestrator of the
// team) runs with the person's token from <dir>/credentials.json. The file (0600, atomic) keeps
// every other field and the notes; max_leads and clones_dir get their defaults when absent, and
// stopped_at goes: starting the factory again (factory.mjs start) resumes it.
// Prints one line, `{"orchestratorId":"…","reused":true|false}`. Exit 1 on failure, 2 on bad usage.

import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadCredentials, STATE_FILE } from './lib/agent.mjs';
import { mask, parseArgs } from './lib/orchestrator.mjs';
import { rpc } from './lib/rpc.mjs';
import { readSettings, writeSettings } from './lib/settings.mjs';

export const DEFAULT_MAX_LEADS = 3;
export const DEFAULT_CLONES_DIR = '~/.agent-factory/repos';

export async function registerOrchestrator({
  orchestratorDir,
  dataDir,
  teamId,
  host,
  rpcImpl = rpc,
}) {
  const creds = loadCredentials(dataDir);
  if (!creds)
    throw new Error(`no saved Factory credentials in ${join(dataDir, 'credentials.json')}`);
  const file = join(orchestratorDir, STATE_FILE);
  let saved;
  try {
    saved = readSettings(file);
  } catch {
    // Never echo the parse error: it quotes the offending line, which may be the key.
    throw new Error(`${file} is malformed; fix or remove it`);
  }
  const data = saved?.data ?? {};
  if (data.role !== undefined && data.role !== 'orchestrator')
    throw new Error(`this folder is a ${data.role}'s (role: ${data.role}), not an orchestrator's`);

  let orchestratorId;
  let key;
  let reused = false;
  if (
    typeof data.orchestrator_id === 'string' &&
    typeof data.key === 'string' &&
    data.team_id === teamId
  ) {
    try {
      await rpcImpl(creds, 'orchestrator.heartbeat', {
        orchestratorId: data.orchestrator_id,
        key: data.key,
      });
      ({ orchestrator_id: orchestratorId, key } = data);
      reused = true;
    } catch {
      // Retired, replaced or unknown: register again.
    }
  }
  if (!reused) {
    const out = await rpcImpl(creds, 'orchestrator.register', { teamId, host });
    if (typeof out?.orchestratorId !== 'string' || typeof out?.key !== 'string')
      throw new Error('Factory sent an unexpected reply to orchestrator.register');
    ({ orchestratorId, key } = out);
  }

  const { stopped_at, ...rest } = data;
  const next = {
    role: 'orchestrator',
    team_id: teamId,
    orchestrator_id: orchestratorId,
    key,
    host,
    max_leads: rest.max_leads ?? DEFAULT_MAX_LEADS,
    clones_dir: rest.clones_dir ?? DEFAULT_CLONES_DIR,
  };
  for (const [k, v] of Object.entries(rest)) if (!(k in next)) next[k] = v;
  writeSettings(file, next, saved?.body ?? '');
  return { orchestratorId, reused, secrets: [key, data.key, creds.token] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const usage =
    'usage: orchestrator-register.mjs --data-dir <dir> <orchestratorDir> --team <teamId> [--host <host>]';
  const args = parseArgs(process.argv.slice(2), ['data-dir', 'team', 'host']);
  if (!args || args.positional.length !== 1 || !args.flags['data-dir'] || !args.flags.team) {
    console.error(usage);
    process.exit(2);
  }
  const { flags, positional } = args;
  const orchestratorDir = resolve(positional[0]);
  const dataDir = resolve(flags['data-dir']);
  // Everything that could be echoed back is masked, also when registering fails.
  let secrets = [loadCredentials(dataDir)?.token];
  try {
    secrets.push(readSettings(join(orchestratorDir, STATE_FILE))?.data?.key);
  } catch {
    // Malformed: registerOrchestrator reports it.
  }
  try {
    const out = await registerOrchestrator({
      orchestratorDir,
      dataDir,
      teamId: flags.team,
      host: flags.host ?? hostname(),
    });
    secrets = [...secrets, ...out.secrets];
    console.log(
      mask(JSON.stringify({ orchestratorId: out.orchestratorId, reused: out.reused }), secrets),
    );
  } catch (e) {
    const what =
      e?.name === 'FactoryError'
        ? `cannot register (${e.code}): ${e.message}`
        : String(e?.message ?? e);
    console.error(mask(`orchestrator-register: ${what}`, secrets));
    process.exit(1);
  }
}

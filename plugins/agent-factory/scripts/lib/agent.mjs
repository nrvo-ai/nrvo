// Reads this session's agent identity from `.claude/agent-factory.local.md` and the Factory
// credentials the SessionStart hook saved.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSettings } from './settings.mjs';

export const STATE_FILE = '.claude/agent-factory.local.md';

const ID_FIELD = { orchestrator: 'orchestrator_id', lead: 'lead_id' };

// { role, id, key, file, data }, or null for a missing or malformed file, an unknown role, or a
// missing id or key. Never throws.
export function readAgent(dir) {
  const file = join(dir, STATE_FILE);
  let settings;
  try {
    settings = readSettings(file);
  } catch {
    return null;
  }
  if (!settings) return null;
  const { data } = settings;
  const idField = ID_FIELD[data.role];
  if (!idField) return null;
  const id = data[idField];
  const key = data.key;
  if (typeof id !== 'string' || !id || typeof key !== 'string' || !key) return null;
  return { role: data.role, id, key, file, data };
}

export function agentRef(agent) {
  return agent.role === 'orchestrator'
    ? { orchestratorId: agent.id, key: agent.key }
    : { leadId: agent.id, key: agent.key };
}

// The Factory base URL without trailing slashes, so `<url>/api/rpc/<op>` has no `//`.
export const normalizeFactoryUrl = (url) => String(url).replace(/\/+$/, '');

// { factoryUrl, token }, or null when the file is missing, malformed or incomplete.
export function loadCredentials(dataDir) {
  try {
    const c = JSON.parse(readFileSync(join(dataDir, 'credentials.json'), 'utf8'));
    if (typeof c?.factoryUrl !== 'string' || typeof c?.token !== 'string') return null;
    return { factoryUrl: normalizeFactoryUrl(c.factoryUrl), token: c.token };
  } catch {
    return null;
  }
}

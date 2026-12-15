// The orchestrator's index of the lead folders it launched:
// `<orchestratorDir>/.claude/agent-factory/leads.json`, a JSON array of absolute paths. The
// launcher adds to it; status (--prune) removes merged leads.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STATE_FILE } from './agent.mjs';
import { readSettings } from './settings.mjs';

const TMUX_SESSION = /^af-[a-z0-9][a-z0-9-]{0,40}$/;

export const leadsIndexPath = (orchestratorDir) =>
  join(orchestratorDir, '.claude', 'agent-factory', 'leads.json');

// The folder paths in the index; [] when it is missing or malformed.
export function readLeadsIndex(orchestratorDir) {
  try {
    const parsed = JSON.parse(readFileSync(leadsIndexPath(orchestratorDir), 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((p) => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

// { dir, file, data, body, feature, tmuxSession } for a lead folder, or null when it holds no
// readable lead file with a factory tmux session name.
export function readLead(dir) {
  let settings;
  try {
    settings = readSettings(join(dir, STATE_FILE));
  } catch {
    return null;
  }
  const data = settings?.data;
  if (
    data?.role !== 'lead' ||
    typeof data.tmux_session !== 'string' ||
    !TMUX_SESSION.test(data.tmux_session)
  )
    return null;
  return {
    dir,
    file: join(dir, STATE_FILE),
    data,
    body: settings.body,
    feature: data.tmux_session.slice(3),
    tmuxSession: data.tmux_session,
  };
}

// SessionStart hook: saves the plugin options to <CLAUDE_PLUGIN_DATA>/credentials.json (0600) so
// the monitor and launcher, which don't get them in their environment, can read them.
// Always exits 0 and prints nothing.

import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeFactoryUrl } from './lib/agent.mjs';

try {
  const url = process.env.CLAUDE_PLUGIN_OPTION_FACTORY_URL;
  const token = process.env.CLAUDE_PLUGIN_OPTION_FACTORY_TOKEN;
  const dir = process.env.CLAUDE_PLUGIN_DATA;
  if (url && token && dir) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'credentials.json');
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ factoryUrl: normalizeFactoryUrl(url), token }), {
      mode: 0o600,
    });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  }
} catch {
  // Never fail the session start.
}
process.exit(0);

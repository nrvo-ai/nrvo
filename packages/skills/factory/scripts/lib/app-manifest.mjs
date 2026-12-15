// The Factory GitHub App: its manifest, the manifest flow's local page and callback, the code
// exchange, the env lines it writes, and the check of a created App.
//
// Secrets here: the manifest `code`, the private key, the webhook secret and the client secret.
// None of them is ever printed, logged, put in an error message or put on a command line.

import { createSign } from 'node:crypto';
import { createServer } from 'node:http';

export const PERMISSIONS = {
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  checks: 'read',
  metadata: 'read',
  members: 'read',
};

export const EVENTS = [
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'check_suite',
  'push',
];

export const ENV_KEYS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_PRIVATE_KEY_PATH',
  'GITHUB_WEBHOOK_SECRET',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET',
];

export const CODE_RE = /^[A-Za-z0-9_-]+$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

// The App manifest GitHub's form takes. `redirectUrl` is where GitHub sends the code: the local
// callback.
export function buildManifest({ name, webhookUrl, publicUrl, redirectUrl }) {
  const setup = `${publicUrl}/github/setup`;
  const m = {
    name,
    url: publicUrl,
    hook_attributes: { url: webhookUrl, active: true },
    redirect_url: redirectUrl,
    callback_urls: [setup],
    setup_url: setup,
    request_oauth_on_install: true,
    public: false,
    default_permissions: { ...PERMISSIONS },
    default_events: [...EVENTS],
  };
  if (redirectUrl === undefined) delete m.redirect_url;
  return m;
}

function envValue(v) {
  const s = String(v);
  return /^[A-Za-z0-9_./:@+-]*$/.test(s) ? s : JSON.stringify(s);
}

// The env lines for a converted App (`app` is GitHub's conversion reply).
export function envLines(app, keyFile) {
  const values = [app.id, app.slug, keyFile, app.webhook_secret, app.client_id, app.client_secret];
  return ENV_KEYS.map((k, i) => `${k}=${envValue(values[i])}\n`).join('');
}

// Keeps every line of `existing` except assignments to the six ENV_KEYS this script writes
// (other GITHUB_* lines, e.g. GITHUB_API_URL, stay), then appends `newLines`.
export function mergeEnvFile(existing, newLines) {
  const keys = new Set(ENV_KEYS);
  const kept = existing.split('\n').filter((l) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l);
    return !(m && keys.has(m[1]));
  });
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  return kept.length ? `${kept.join('\n')}\n${newLines}` : newLines;
}

// Reads KEY=VALUE lines (optionally `export`, optionally double- or single-quoted).
export function parseEnvFile(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
      try {
        v = JSON.parse(v);
      } catch {
        v = v.slice(1, -1);
      }
    } else if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

// The code from a pasted value: the bare code, or a callback URL carrying `code=`.
export function codeFrom(text) {
  const s = String(text ?? '').trim();
  if (/^https?:\/\//.test(s)) {
    try {
      return new URL(s).searchParams.get('code') ?? '';
    } catch {
      return '';
    }
  }
  return s;
}

// Exchanges the manifest code for the App's credentials. The endpoint needs no authentication,
// so the code goes straight to GitHub over HTTPS and never onto a command line (as it would with
// `gh api`). The reply holds secrets: errors never quote it.
export async function exchange(
  code,
  { apiUrl = 'https://api.github.com', fetchImpl = fetch } = {},
) {
  if (typeof code !== 'string' || !CODE_RE.test(code))
    throw new Error('bad code: expected letters, digits, _ or -');
  let res;
  let text;
  try {
    res = await fetchImpl(`${apiUrl}/app-manifests/${code}/conversions`, {
      method: 'POST',
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(30_000),
    });
    text = await res.text();
  } catch {
    throw new Error('cannot reach GitHub to exchange the code');
  }
  if (!res.ok)
    throw new Error(
      `GitHub refused the code (HTTP ${res.status}); codes expire after an hour and work once`,
    );
  let app;
  try {
    app = JSON.parse(text);
  } catch {
    app = null;
  }
  const ok =
    app &&
    Number.isInteger(app.id) &&
    typeof app.slug === 'string' &&
    SLUG_RE.test(app.slug) &&
    typeof app.html_url === 'string' &&
    ['pem', 'webhook_secret', 'client_id', 'client_secret'].every(
      (k) => typeof app[k] === 'string' && app[k],
    );
  if (!ok) throw new Error('GitHub sent an unexpected reply to the code exchange');
  return app;
}

const html = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

function formAction(owner, state) {
  const base = owner
    ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/new`
    : 'https://github.com/settings/apps/new';
  return `${base}?state=${encodeURIComponent(state)}`;
}

function page(manifest, owner, state) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Create the Factory GitHub App</title></head>
<body style="font-family: sans-serif; max-width: 40em; margin: 4em auto">
<h1>Create the Factory GitHub App</h1>
<p>GitHub will show the App <b>${html(manifest.name)}</b>${owner ? ` for the organization <b>${html(owner)}</b>` : ''}.
Check the name, then click <b>Create GitHub App</b> there.</p>
<form action="${html(formAction(owner, state))}" method="post">
<input type="hidden" name="manifest" value="${html(JSON.stringify(manifest))}">
<button type="submit">Continue to GitHub</button>
</form>
</body></html>
`;
}

function reply(res, status, text) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(text);
}

// Serves the "Continue to GitHub" page on 127.0.0.1 and waits for GitHub's redirect to
// /callback. Returns { url, done, close }: `done` resolves with the code once a callback carries
// the right state, and rejects on timeout. Requests whose Host isn't this server's are refused
// (a web page can't rebind a name to 127.0.0.1 and read the state).
export async function runServer({ port = 8799, state, manifest, owner, timeoutMs = 15 * 60_000 }) {
  let resolveDone;
  let rejectDone;
  const done = new Promise((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });
  let actualPort;
  const server = createServer((req, res) => {
    const hosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
    if (!hosts.includes(req.headers.host)) return reply(res, 421, 'Wrong host.\n');
    const url = new URL(req.url, `http://127.0.0.1:${actualPort}`);
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      return res.end(page(manifest, owner, state));
    }
    if (req.method === 'GET' && url.pathname === '/callback') {
      const code = url.searchParams.get('code') ?? '';
      if (url.searchParams.get('state') !== state)
        return reply(
          res,
          400,
          'The state does not match. Start again from the page this script opened.\n',
        );
      if (!CODE_RE.test(code)) return reply(res, 400, 'Bad code.\n');
      reply(res, 200, 'The App was created. You can close this tab and go back to Claude Code.\n');
      resolveDone(code);
      return;
    }
    reply(res, 404, 'Not found.\n');
  });
  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(port, '127.0.0.1', res);
  });
  actualPort = server.address().port;
  const timer = setTimeout(() => rejectDone(new Error('timed out waiting for GitHub')), timeoutMs);
  const close = () => {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
    rejectDone(new Error('closed'));
  };
  done.then(
    () => setImmediate(close),
    () => close(),
  );
  return { url: `http://127.0.0.1:${actualPort}/`, port: actualPort, done, close };
}

const b64url = (v) =>
  Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

// An App JWT (RS256), valid for 9 minutes from 60 s ago, as GitHub recommends for clock drift.
export function appJwt(appId, pem, now = Date.now()) {
  const iat = Math.floor(now / 1000) - 60;
  const head = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({ iat, exp: iat + 600, iss: String(appId) })}`;
  const sig = createSign('RSA-SHA256').update(head).sign(pem).toString('base64url');
  return `${head}.${sig}`;
}

const LEVEL = { read: 1, write: 2, admin: 3 };

// Rows comparing an App (GitHub's GET /app reply) with the manifest: { kind, name, want, got, ok }.
export function compareApp(app) {
  const rows = [];
  for (const [name, want] of Object.entries(PERMISSIONS)) {
    const got = app?.permissions?.[name] ?? null;
    rows.push({ kind: 'permission', name, want, got, ok: (LEVEL[got] ?? 0) >= LEVEL[want] });
  }
  const events = new Set(Array.isArray(app?.events) ? app.events : []);
  for (const name of EVENTS)
    rows.push({
      kind: 'event',
      name,
      want: 'on',
      got: events.has(name) ? 'on' : null,
      ok: events.has(name),
    });
  return rows;
}

// GET /app as the App, with a JWT signed by its key. Errors never quote the reply.
export async function fetchApp({
  appId,
  pem,
  apiUrl = 'https://api.github.com',
  fetchImpl = fetch,
}) {
  let jwt;
  try {
    jwt = appJwt(appId, pem);
  } catch {
    throw new Error(
      "cannot sign a JWT with the private key: is GITHUB_APP_PRIVATE_KEY_PATH the App's .pem?",
    );
  }
  let res;
  let text;
  try {
    res = await fetchImpl(`${apiUrl}/app`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${jwt}`,
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(30_000),
    });
    text = await res.text();
  } catch {
    throw new Error('cannot reach GitHub to check the App');
  }
  if (!res.ok)
    throw new Error(
      `GitHub refused the App's JWT (HTTP ${res.status}): check GITHUB_APP_ID and the key`,
    );
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('GitHub sent an unexpected reply to GET /app');
  }
}

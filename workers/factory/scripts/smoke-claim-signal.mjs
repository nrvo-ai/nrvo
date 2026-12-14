#!/usr/bin/env node

// Smoke check 12 (README, "Smoke checks"): does open-compute keep a Workflow event sent before
// the instance waits for it? Factory's install claim wakes the GitHubEventFlow instances waiting
// for it with `sendEvent`; a claim that lands just before an instance reaches its `waitForEvent`
// must not be lost (else the event waits for the hourly claim check).
//
//   node workers/factory/scripts/smoke-claim-signal.mjs --url http://factory.<account-id>.localhost:8787
//
// A person can't make that order happen (an instance reaches its wait ~130 ms after the delivery;
// a claim through GitHub takes seconds), so the script makes it happen with the Workflows API:
// - early (the check): post a signed `issues` delivery for an installation no team claimed; once
//   its instance waits, pause it, send the claim's event, resume it. The instance replays its
//   finished steps and calls `waitForEvent` again, after the event was sent.
// - control: the same delivery, with the event sent while the instance waits (the usual order).
// Each passes when the instance completes through its `apply` step within --timeout seconds.
//
// Needs the dev sign-in (DEV_LOGIN=1): the event names a team, "Smoke 12" of
// smoke12@example.com, created on first use. The installation ids are random and fake, so `apply`
// skips them and writes nothing; each run leaves one claim-waiter row per case in the account
// object (a real claim would delete it). The webhook secret is read from --secrets and never
// printed. Options: --secrets <path> (default ~/.config/nrvo-factory/secrets.json),
// --workflow <name> (default factory-github-event), --timeout <seconds> (default 15).

import { execFile } from 'node:child_process';
import { createHmac, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string' },
    secrets: { type: 'string', default: join(homedir(), '.config/nrvo-factory/secrets.json') },
    workflow: { type: 'string', default: 'factory-github-event' },
    timeout: { type: 'string', default: '15' },
  },
});

const fail = (message) => {
  console.error(`smoke-claim-signal: ${message}`);
  process.exit(2);
};

if (!args.url) fail('--url is required: Factory’s public URL (FACTORY_PUBLIC_URL)');
const url = args.url.replace(/\/+$/, '');
const timeoutMs = Number(args.timeout) * 1000;
if (!(timeoutMs > 0)) fail('--timeout must be a positive number of seconds');
let secret;
try {
  secret = JSON.parse(readFileSync(args.secrets, 'utf8')).GITHUB_WEBHOOK_SECRET;
} catch (e) {
  fail(`cannot read ${args.secrets}: ${e.message}`);
}
if (!secret) fail(`${args.secrets} has no GITHUB_WEBHOOK_SECRET`);

// The `cf` project: ocd resolves the Worker's account from it.
const project = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `ocd cf --system workflows instances <args>`; its JSON output (after the target line). */
function cf(...cfArgs) {
  return new Promise((resolve, reject) => {
    execFile(
      'ocd',
      ['cf', '--system', 'workflows', 'instances', ...cfArgs, '--workflow-name', args.workflow],
      { cwd: project, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const out = `${stdout}`;
        const at = out.search(/^[{[]/m);
        if (err || at < 0)
          return reject(new Error(`cf ${cfArgs[0]} failed: ${(stderr || out).trim().slice(-400)}`));
        resolve(JSON.parse(out.slice(at)));
      },
    );
  });
}

const instance = async (id) => {
  const d = await cf('get', id);
  return { status: d.status, steps: d.steps.map((s) => s.name), output: d.output };
};

/** Polls instance `id` until `done(state)` or the timeout; the last state seen. */
async function until(id, done) {
  const deadline = Date.now() + timeoutMs;
  let state;
  for (;;) {
    state = await instance(id).catch(() => null);
    if (state && done(state)) return { state, ok: true };
    if (Date.now() > deadline) return { state, ok: false };
    await sleep(500);
  }
}

/** Signs in as the smoke user and returns the id of its "Smoke 12" team (created once). */
async function smokeTeam() {
  const login = await fetch(`${url}/auth/dev-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: url },
    body: JSON.stringify({ email: 'smoke12@example.com' }),
  });
  if (!login.ok) fail(`dev sign-in refused (${login.status}): is DEV_LOGIN=1 set on this build?`);
  const cookie = login.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  const rpc = async (op, input) => {
    const r = await fetch(`${url}/api/rpc/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url, cookie },
      body: JSON.stringify(input),
    });
    const body = await r.json();
    if (!body.ok) fail(`${op}: ${body.error?.message ?? r.status}`);
    return body.data;
  };
  const teams = await rpc('teams.list', {});
  const found = teams.find((t) => t.name === 'Smoke 12');
  return found ? found.id : (await rpc('teams.save', { name: 'Smoke 12' })).id;
}

/** Posts a signed `issues` delivery for a fake, unclaimed installation; returns its id. */
async function postDelivery(label) {
  const deliveryId = `smoke12-${label}-${Date.now()}-${randomInt(1e6)}`;
  const body = JSON.stringify({
    action: 'opened',
    installation: { id: 900_000_000 + randomInt(99_999_999) },
    repository: { id: 1, full_name: 'smoke/none' },
    issue: { number: 1, title: 'smoke 12', body: 'no mention', labels: [], user: { login: 's' } },
    sender: { login: 's' },
  });
  const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  const r = await fetch(`${url}/hooks/github`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'issues',
      'x-github-delivery': deliveryId,
      'x-hub-signature-256': signature,
    },
    body,
  });
  if (r.status !== 202) fail(`the webhook answered ${r.status} (wrong GITHUB_WEBHOOK_SECRET?)`);
  return deliveryId;
}

const waitingForClaim = (s) => s.status === 'waiting' && s.steps.includes('claimed 1');
const applied = (s) => s.status === 'complete' && s.steps.includes('apply');

async function runCase(label, teamId, early) {
  const id = await postDelivery(label);
  const parked = await until(id, waitingForClaim);
  if (!parked.ok) return { label, id, pass: false, why: 'never waited for its claim', ...parked };
  const send = () =>
    cf(
      'events',
      'send',
      'installation-claimed',
      '--instance-id',
      id,
      '--body',
      JSON.stringify({ teamId }),
    );
  if (early) {
    await cf('pause', id, '--status', 'pause');
    const paused = await until(id, (s) => s.status === 'paused');
    if (!paused.ok) return { label, id, pass: false, why: 'could not be paused', ...paused };
    await send();
    // Paused, it must not have run on: the event waits for the replayed `waitForEvent`.
    const held = await instance(id);
    if (held.status !== 'paused')
      return { label, id, pass: false, why: 'ran while paused', state: held };
    await cf('resume', id, '--status', 'resume');
  } else {
    await send();
  }
  const woke = await until(id, applied);
  return {
    label,
    id,
    pass: woke.ok,
    why: woke.ok ? 'woke and applied' : 'did not wake (the event was lost)',
    state: woke.state,
  };
}

const teamId = await smokeTeam();
const results = [];
results.push(await runCase('early', teamId, true));
results.push(await runCase('control', teamId, false));
for (const r of results)
  console.log(
    `${r.pass ? 'PASS' : 'FAIL'} ${r.label.padEnd(7)} ${r.why}: ${r.id} ${r.state?.status ?? '?'} [${r.state?.steps?.join(', ') ?? ''}]`,
  );
process.exit(results.every((r) => r.pass) ? 0 : 1);

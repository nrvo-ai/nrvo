// The launcher: turns a claimed card into a running lead in its own clone and tmux session.
//   node launch-lead.mjs [--data-dir <dir>] <orchestratorDir> <cardId> <feature>
//   node launch-lead.mjs [--data-dir <dir>] --relaunch <orchestratorDir> <leadDir>
// The plugin data folder is --data-dir, else CLAUDE_PLUGIN_DATA.
// Prints the result as JSON on stdout (never a key). Exits 1 with a message on failure.
//
// Layout, all under clones_dir (the factory's own, never the person's clones):
//   <owner>/<repo>.git          a bare cache only the launcher writes (leads can't)
//   <owner>/<repo>/af-<feature> each lead's own clone, borrowing objects from the cache
// The launcher runs git in a lead's clone only while creating it, before the lead exists. After
// that the lead may change anything in its own .git, so the launcher never runs git there again:
// a relaunch rewrites the helper path in a copy of the config file and moves it into place.
// Every git call here runs without global or system config, and authenticates as the new lead
// through environment config (an http.extraHeader), so no key or token is ever on a command line
// or in a config file. The lead's clone names only the factory credential helper.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { loadCredentials, normalizeFactoryUrl, STATE_FILE } from './lib/agent.mjs';
import { leadSettings } from './lib/lead-settings.mjs';
import { FactoryError, rpc } from './lib/rpc.mjs';
import { readSettings, writeAtomic, writeSettings } from './lib/settings.mjs';

const FEATURE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const MAX_FEATURE = 41;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// No `.` or `..` parts, and no part ending in `.git`: `<owner>/<repo>.git` is the cache's folder,
// which no lead folder may sit inside.
const validRepo = (repo) =>
  typeof repo === 'string' &&
  REPO.test(repo) &&
  !repo.split('/').some((p) => p === '.' || p === '..' || /\.git$/i.test(p));
const DEFAULT_CLONES_DIR = '~/.agent-factory/repos';
const FIRST_PROMPT = 'You are a factory lead. Run /agent-factory:lead.';
const RESUME_PROMPT = 'You were restarted. Run /agent-factory:lead to resume.';
const MAX_REGISTER_TRIES = 5;
const HOUR_MS = 3600_000;
const KEEP_RELAUNCHES = 10;
// The person's ways to authenticate that git or gh would pick up from the environment: an
// askpass program, their SSH agent or SSH command, GitHub tokens, and injected git config.
const PERSON_AUTH_VARS = [
  'SSH_AUTH_SOCK',
  'SSH_ASKPASS',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  // The person's Factory token, which the factory program reads from its environment.
  'FACTORY_TOKEN',
  'FACTORY_URL',
];
const GIT_LOCATION_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];
// git's tracing, which can write request headers (a token) to a terminal or a file.
const GIT_TRACE_VARS = [
  'GIT_TRACE',
  'GIT_TRACE_CURL',
  'GIT_TRACE_CURL_NO_DATA',
  'GIT_TRACE_PACKET',
  'GIT_TRACE_PACK_ACCESS',
  'GIT_TRACE_PACKFILE',
  'GIT_TRACE_PERFORMANCE',
  'GIT_TRACE_SETUP',
  'GIT_TRACE_SHALLOW',
  'GIT_TRACE2',
  'GIT_TRACE2_EVENT',
  'GIT_TRACE2_PERF',
  'GIT_TRACE_REDACT',
  'GIT_CURL_VERBOSE',
];
// The `env …` prefix of the lead's pane command. The lead's whole session runs without the
// person's credentials, without their global or system git config (so neither their credential
// helpers nor their url rewrites, e.g. https -> their SSH key, apply), and with an empty gh
// config folder (so a plain `gh` finds no login of theirs). An empty GIT_ASKPASS stops git
// falling back to core.askPass or SSH_ASKPASS. CLAUDE_CONFIG_DIR is the launcher's own, so the
// lead reads the config the clone's trust was written to. This runs inside the pane command, so
// the tmux server's global environment can't override any of it.
function leadEnv({ claudeConfigDir, ghConfigDir }) {
  const unset = [
    ...PERSON_AUTH_VARS,
    ...GIT_LOCATION_VARS,
    ...GIT_TRACE_VARS,
    ...(claudeConfigDir ? [] : ['CLAUDE_CONFIG_DIR']),
  ];
  return [
    'env',
    ...unset.flatMap((v) => ['-u', v]),
    ...(claudeConfigDir ? [`CLAUDE_CONFIG_DIR=${claudeConfigDir}`] : []),
    'GIT_ASKPASS=',
    'GIT_CONFIG_GLOBAL=/dev/null',
    'GIT_CONFIG_NOSYSTEM=1',
    `GH_CONFIG_DIR=${ghConfigDir}`,
    // Marks the session as the lead: the monitor, the stop gate and the lead skill act as a lead
    // only with it, so a person's own `claude` in a lead folder never does.
    'AGENT_FACTORY_LEAD=1',
  ];
}

// `<dataDir>/gh-empty`, an empty folder (0700) for the lead's GH_CONFIG_DIR.
function emptyGhConfigDir(dataDir) {
  const dir = join(dataDir, 'gh-empty');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

// Config for the launcher's own git (defence in depth; leads can't write where it runs): no hooks,
// no fsmonitor command, no configured credential helper, TLS verified, no proxy, and https as the
// only transport.
const LAUNCHER_GIT_CONFIG = [
  ['core.hooksPath', '/dev/null'],
  ['credential.helper', ''],
  ['core.fsmonitor', 'false'],
  ['http.sslVerify', 'true'],
  ['http.proxy', ''],
  ['protocol.allow', 'never'],
  ['protocol.https.allow', 'always'],
];
const TMUX_SESSION = /^af-[a-z0-9][a-z0-9-]{0,40}$/;
const APP_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;
const GITHUB_API = 'https://api.github.com';
const EXCLUDES = ['.claude/*.local.md', '.claude/settings.local.json'];

const execFileP = promisify(execFile);
async function defaultExec(cmd, args, opts = {}) {
  const { stdout } = await execFileP(cmd, args, {
    ...opts,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return { stdout };
}

const fail = (message) => new Error(message);
// A failure that blocks the card with this reason, and exits with it as the message.
const blocking = (reason) => Object.assign(new Error(reason), { blockReason: reason });
const trustNeeded = (clone) =>
  blocking(`trust needed: run \`claude\` once in ${clone}, accept, then /exit`);
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const expandHome = (p, home) =>
  p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p;
// clones_dir from the orchestrator's file: `~` is the home folder, and a relative path is taken
// from the orchestrator's folder (never from wherever the launcher happens to run).
export const clonesDirOf = (orc, orchestratorDir, home) =>
  resolve(orchestratorDir, expandHome(String(orc.clones_dir ?? DEFAULT_CLONES_DIR), home));
const LEAD_ID = /^[A-Za-z0-9_-]{1,100}$/;

// The lead's settings in a file only the launcher writes, outside the lead's folder:
// `<dataDir>/leads/<leadId>.settings.json` (folder 0700, file 0600). The lead's claude starts
// with it as --settings, which ranks above the folder's own settings files.
function writeOwnedSettings(dataDir, leadId, settings) {
  if (!LEAD_ID.test(String(leadId))) throw fail(`Not a lead id: ${JSON.stringify(leadId)}`);
  const dir = join(dataDir, 'leads');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, `${leadId}.settings.json`);
  writeAtomic(file, `${JSON.stringify(settings, null, 2)}\n`);
  return file;
}

// Whether Claude Code has a conversation to `--continue` in `folder`: a transcript in
// `<config>/projects/<folder with every other character than a letter or digit as ->`.
function hasConversation(configDir, folder) {
  const paths = new Set([folder]);
  try {
    paths.add(realpathSync(folder));
  } catch {
    // Only the path as given.
  }
  for (const path of paths) {
    try {
      if (
        readdirSync(join(configDir, 'projects', path.replace(/[^a-zA-Z0-9]/g, '-'))).some((f) =>
          f.endsWith('.jsonl'),
        )
      )
        return true;
    } catch {
      // No such folder.
    }
  }
  return false;
}

// The environment for every git call: no global or system config, no prompts or askpass, none
// of the person's credentials, nothing inherited that could point git elsewhere. With a token,
// github.com requests carry it as a header.
function gitEnv(token, extraConfig = []) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (
      /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(k) ||
      /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)$/.test(k)
    )
      delete env[k];
    if (/^GIT_TRACE/.test(k) || k === 'GIT_CURL_VERBOSE') delete env[k];
  }
  for (const k of PERSON_AUTH_VARS) delete env[k];
  env.GIT_ASKPASS = '';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  const config = [...LAUNCHER_GIT_CONFIG, ...extraConfig];
  if (token)
    config.push([
      'http.https://github.com/.extraHeader',
      `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
    ]);
  config.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(config.length);
  return env;
}

// A lead can write anything in its own folder, and a repo can check anything out into it, so
// before the launcher writes there it makes sure the folder it writes in is the lead's own:
// `<leadDir>/<parts…>`, each step a real folder (no symlinks) that resolves to itself. With
// `create`, a missing folder is made. Returns the folder.
function leadFolder(leadDir, parts, { create = false } = {}) {
  const notPlain = (path) => fail(`${path} is not a plain folder`);
  const isFolder = (st) => st && !st.isSymbolicLink() && st.isDirectory();
  if (!isFolder(lstatSync(leadDir, { throwIfNoEntry: false }))) throw notPlain(leadDir);
  let dir = leadDir;
  for (const part of parts) {
    dir = join(dir, part);
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st && create) mkdirSync(dir);
    else if (!isFolder(st)) throw notPlain(dir);
  }
  if (realpathSync(dir) !== join(realpathSync(leadDir), ...parts)) throw notPlain(dir);
  return dir;
}

// The factory credential helper as the only helper (the empty entry clears any inherited list),
// as `git config` argument lists. Rewritten on every launch and relaunch, so the helper path
// follows the installed plugin.
// --use-env-proxy: inside a lead's sandbox the only way out is the sandbox's proxy (HTTPS_PROXY),
// which Node's fetch ignores without it (Node 22.21 / 24.5 and later; see package.json engines).
// env -u NO_PROXY -u no_proxy: the sandbox's NO_PROXY lists localhost and private ranges, which the
// sandbox won't let node reach directly; without it, a Factory there is reached through the proxy.
export const credentialHelperCommand = (pluginRoot, dataDir) =>
  `!env -u NO_PROXY -u no_proxy node --use-env-proxy ${shellQuote(join(pluginRoot, 'scripts', 'git-credential-factory'))} ${shellQuote(dataDir)}`;

async function setHelper(gitConfig, pluginRoot, dataDir) {
  await succeeds(gitConfig(['--unset-all', 'credential.helper'])); // exits 5 when none is set
  await gitConfig(['--add', 'credential.helper', '']);
  await gitConfig(['--add', 'credential.helper', credentialHelperCommand(pluginRoot, dataDir)]);
}

// A relaunch's only change to a lead's clone, without running git in it: the helper is set in a
// private copy of `<leadDir>/.git/config`, which then replaces the original by rename. The lead
// folder, its .git and the config must be a real folder, folder and file (no symlinks), so the
// write can't land outside the lead's own clone.
async function rewriteLeadHelper(exec, leadDir, pluginRoot, dataDir) {
  const configFile = join(leadDir, '.git', 'config');
  // Run again right before each write, since the lead may swap a path at any time: .git is the
  // lead's own real folder and the config a real file inside it.
  const checked = () => {
    const gitDir = leadFolder(leadDir, ['.git']);
    const st = lstatSync(configFile, { throwIfNoEntry: false });
    if (
      !st ||
      st.isSymbolicLink() ||
      !st.isFile() ||
      realpathSync(configFile) !== join(realpathSync(leadDir), '.git', 'config')
    ) {
      throw fail(`${configFile} is not a plain file`);
    }
    return gitDir;
  };
  checked();
  const work = mkdtempSync(join(tmpdir(), 'af-config-'));
  try {
    const copy = join(work, 'config');
    writeFileSync(copy, readFileSync(configFile), { mode: 0o600 });
    await setHelper(
      (args) => exec('git', ['config', '--file', copy, ...args], { cwd: work, env: gitEnv() }),
      pluginRoot,
      dataDir,
    );
    const tmp = join(checked(), `config.${randomBytes(12).toString('hex')}.tmp`);
    writeFileSync(tmp, readFileSync(copy), { mode: statSync(configFile).mode & 0o777, flag: 'wx' });
    try {
      checked();
      renameSync(tmp, configFile);
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        // Nothing to clean up.
      }
      throw e;
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Claude Code's trust for a lead's clone folder, in <home>/.claude.json.
// Returns whether the folder is trusted. With `grant`, an untrusted clone is trusted first:
// a read-modify-write that keeps every other key and the file's mode, written atomically.
// Only ever a path inside clones_dir. A file that doesn't parse
// is left alone and counts as untrusted.
// The file is `$CLAUDE_CONFIG_DIR/.claude.json` when that is set (claudeConfigDir), else
// `<home>/.claude.json`; a symlinked file (even a dangling one) is written at its target and
// stays a symlink.
// Follows a chain of symlinks to the final path, which may not exist yet.
function linkTarget(file) {
  let path = file;
  for (let hops = 0; hops < 40; hops++) {
    let st;
    try {
      st = lstatSync(path);
    } catch {
      return path;
    }
    if (!st.isSymbolicLink()) return path;
    path = resolve(dirname(path), readlinkSync(path));
  }
  throw fail(`Too many symlinks at ${file}`);
}

export function ensureCloneTrust({
  home,
  clone,
  clonesDir,
  grant,
  claudeConfigDir = process.env.CLAUDE_CONFIG_DIR,
}) {
  const root = resolve(clonesDir);
  const path = resolve(clone);
  if (!path.startsWith(root + sep)) throw fail(`Refusing to trust ${path}: not inside ${root}`);
  const file = linkTarget(join(claudeConfigDir || home, '.claude.json'));
  let config = {};
  let mode = 0o600;
  if (existsSync(file)) {
    try {
      config = JSON.parse(readFileSync(file, 'utf8'));
      mode = statSync(file).mode & 0o777;
    } catch {
      return false;
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  }
  const projects =
    config.projects && typeof config.projects === 'object' && !Array.isArray(config.projects)
      ? config.projects
      : null;
  if (projects?.[path]?.hasTrustDialogAccepted === true) return true;
  if (!grant) return false;
  if (config.projects !== undefined && !projects) return false;
  const entry = projects?.[path] && typeof projects[path] === 'object' ? projects[path] : {};
  const next = {
    ...config,
    projects: { ...(projects ?? {}), [path]: { ...entry, hasTrustDialogAccepted: true } },
  };
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode, flag: 'wx' });
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // Nothing to clean up.
    }
    throw e;
  }
  return true;
}

async function succeeds(promise) {
  try {
    await promise;
    return true;
  } catch {
    return false;
  }
}

// `feature`, then `feature-2`, `feature-3`, …, each trimmed to fit Factory's 41 characters.
function candidate(feature, n) {
  if (n === 1) return feature;
  const suffix = `-${n}`;
  return `${feature.slice(0, MAX_FEATURE - suffix.length).replace(/-+$/, '')}${suffix}`;
}

// Parses `git ls-remote --symref` output: the default branch and a sha per ref.
function parseLsRemote(stdout) {
  const refs = new Map();
  let head = null;
  for (const line of stdout.split('\n')) {
    const sym = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line);
    if (sym) head = sym[1];
    const ref = /^([0-9a-f]{40,64})\t(\S+)$/.exec(line);
    if (ref) refs.set(ref[2], ref[1]);
  }
  return { head, refs };
}

// The commit author for a lead: the GitHub App's bot account, so GitHub shows its commits as the
// App's. The slug comes from Factory's /api/capabilities; the account's id, which GitHub's noreply
// address needs, from GitHub's GET /users/<slug>[bot], asked with the lead's installation token.
// Never a fixed name: a noreply address names a real account, and it must be the App's.
export async function appBotIdentity({
  factoryUrl,
  token,
  githubApiUrl = GITHUB_API,
  fetchImpl = fetch,
}) {
  const getJson = async (url, headers = {}) => {
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw fail(`Cannot reach ${new URL(url).host}`);
    }
    if (!res.ok)
      throw fail(`${new URL(url).host} answered HTTP ${res.status} for ${new URL(url).pathname}`);
    try {
      return await res.json();
    } catch {
      throw fail(`${new URL(url).host} sent a non-JSON reply`);
    }
  };
  const caps = await getJson(`${factoryUrl}/api/capabilities`);
  const slug = caps?.data?.appSlug;
  if (typeof slug !== 'string' || !APP_SLUG.test(slug))
    throw fail('Factory names no GitHub App (appSlug in /api/capabilities)');
  const login = `${slug}[bot]`;
  const user = await getJson(`${githubApiUrl}/users/${encodeURIComponent(login)}`, {
    authorization: `Bearer ${token}`,
    'x-github-api-version': '2022-11-28',
  });
  if (
    user?.login !== login ||
    user?.type !== 'Bot' ||
    !Number.isInteger(user?.id) ||
    user.id <= 0
  ) {
    throw fail(`GitHub has no bot account ${login}`);
  }
  return { name: login, email: `${user.id}+${login}@users.noreply.github.com` };
}

export async function launchLead({
  orchestratorDir,
  cardId,
  feature,
  pluginRoot,
  dataDir,
  exec = defaultExec,
  rpcImpl = rpc,
  home = homedir(),
  claudeConfigDir = process.env.CLAUDE_CONFIG_DIR,
  githubApiUrl = GITHUB_API,
  fetchImpl = fetch,
}) {
  if (typeof feature !== 'string' || !FEATURE.test(feature)) {
    throw fail(
      `The feature must be lowercase letters, digits and dashes (at most ${MAX_FEATURE}): ${JSON.stringify(feature)}`,
    );
  }
  if (!orchestratorDir || !isAbsolute(orchestratorDir))
    throw fail('The orchestrator folder must be an absolute path');

  // 1. Card and orchestrator.
  const orc = readSettings(join(orchestratorDir, STATE_FILE))?.data;
  if (orc?.role !== 'orchestrator' || !orc.orchestrator_id || !orc.key) {
    throw fail(
      `No orchestrator registration in ${join(orchestratorDir, STATE_FILE)}; start the factory there first (factory.mjs start)`,
    );
  }
  const creds = dataDir ? loadCredentials(dataDir) : null;
  if (!creds)
    throw fail(
      'No Factory credentials saved; start a Claude Code session with the plugin configured',
    );
  const card = await rpcImpl(creds, 'cards.get', { cardId });
  const repo = card?.repoFullName;
  if (!validRepo(repo)) {
    throw fail(`The card has no usable repository: ${JSON.stringify(repo)}`);
  }
  const prNumber =
    card.source === 'pr' && Number.isInteger(card.sourceNumber) ? card.sourceNumber : undefined;
  const factoryUrl =
    typeof orc.factory_url === 'string' && orc.factory_url
      ? normalizeFactoryUrl(orc.factory_url)
      : creds.factoryUrl;
  const clonesDir = clonesDirOf(orc, orchestratorDir, home);
  const [owner, name] = repo.split('/');
  const cache = join(clonesDir, owner, `${name}.git`);
  const leadDirOf = (f) => join(clonesDir, owner, name, `af-${f}`);
  const cacheGit = (args, token) => exec('git', ['-C', cache, ...args], { env: gitEnv(token) });

  // 2. A free feature name: no lead folder and no tmux session.
  const isFree = async (f) =>
    !existsSync(leadDirOf(f)) &&
    !(await succeeds(exec('tmux', ['has-session', '-t', `=af-${f}`], {})));
  let n = 0;
  const nextFree = async () => {
    for (n += 1; n < 100; n += 1) {
      const f = candidate(feature, n);
      if (await isFree(f)) return f;
    }
    throw fail(`No free feature name for ${feature}`);
  };

  // 3. Register. A label conflict moves on to the next free name.
  let chosen;
  let lead;
  for (let tries = 1; ; tries += 1) {
    chosen = await nextFree();
    try {
      lead = await rpcImpl(creds, 'leads.register', {
        orchestrator: { orchestratorId: orc.orchestrator_id, key: orc.key },
        cardId,
        feature: chosen,
        branch: `feat/${chosen}`,
        ...(prNumber !== undefined ? { prNumber } : {}),
        host: hostname(),
        tmuxSession: `af-${chosen}`,
      });
      break;
    } catch (e) {
      const labelTaken =
        e instanceof FactoryError && e.code === 'conflict' && /label/i.test(e.message);
      if (!labelTaken || tries >= MAX_REGISTER_TRIES) throw e;
    }
  }
  const tmuxSession = `af-${chosen}`;
  // Called `worktree` in the result and the orchestrator's index: the lead's working folder.
  const worktree = leadDirOf(chosen);
  const leadGit = (args) => exec('git', ['-C', worktree, ...args], { env: gitEnv() });

  // Anything failing from here on leaves a registered lead: block its card, best-effort, so a
  // person sees why, then report the original error.
  let step = 'starting';
  try {
    // 4. The factory's cache, fetched as the new lead.
    step = 'getting a GitHub token';
    let token;
    try {
      ({ token } = await rpcImpl(creds, 'github.token', {
        lead: { leadId: lead.leadId, key: lead.key },
      }));
    } catch (e) {
      // Factory refuses a repository it can't trust (not protected): its message says what to fix.
      if (e instanceof FactoryError && e.code === 'forbidden') throw blocking(e.message);
      throw e;
    }
    step = "finding the App's bot account";
    const bot = await appBotIdentity({ factoryUrl, token, githubApiUrl, fetchImpl });
    step = 'preparing the cache';
    const remoteUrl = `https://github.com/${repo}.git`;
    if (!existsSync(cache)) {
      mkdirSync(cache, { recursive: true });
      await cacheGit(['init', '-q', '--bare']);
    }

    step = 'reading the remote branches';
    const patterns = [
      'HEAD',
      ...(prNumber !== undefined ? ['refs/heads/*', `refs/pull/${prNumber}/head`] : []),
    ];
    const remote = parseLsRemote(
      (await cacheGit(['ls-remote', '--symref', remoteUrl, ...patterns], token)).stdout,
    );
    const defaultBranch = remote.head;
    if (!defaultBranch) throw fail(`Cannot find the default branch of ${repo}`);
    let branch = `feat/${chosen}`;
    if (prNumber !== undefined) {
      // The PR's head branch: the branch of this repo at the PR's head commit.
      const sha = remote.refs.get(`refs/pull/${prNumber}/head`);
      let heads = [...remote.refs]
        .filter(([ref, s]) => ref.startsWith('refs/heads/') && s === sha)
        .map(([ref]) => ref.slice('refs/heads/'.length));
      if (heads.length > 1) heads = heads.filter((h) => h !== defaultBranch);
      if (!sha || heads.length !== 1)
        throw fail(`Cannot find the head branch of ${repo}#${prNumber} in ${repo}`);
      branch = heads[0];
    }
    step = 'fetching';
    // No auto-gc: lead clones borrow the cache's objects.
    await cacheGit(
      ['fetch', '-q', '--prune', '--no-auto-gc', remoteUrl, '+refs/heads/*:refs/heads/*'],
      token,
    );
    await cacheGit(['symbolic-ref', 'HEAD', `refs/heads/${defaultBranch}`]);

    // 5. The lead's own clone, from the cache (a local path, so the file transport for this one
    // call), configured and checked out before the lead exists. --shared: the clone borrows the
    // cache's objects by path (objects/info/alternates) and gets no hardlinks to the cache's
    // files, which a lead could otherwise rewrite in place.
    step = 'creating the lead clone';
    mkdirSync(dirname(worktree), { recursive: true });
    await exec('git', ['clone', '-q', '--no-checkout', '--shared', cache, worktree], {
      env: gitEnv(undefined, [['protocol.file.allow', 'always']]),
    });
    await leadGit(['remote', 'set-url', 'origin', remoteUrl]);
    await leadGit(['config', 'user.name', bot.name]);
    await leadGit(['config', 'user.email', bot.email]);
    await setHelper((args) => leadGit(['config', ...args]), pluginRoot, dataDir);
    if (prNumber !== undefined)
      await leadGit(['checkout', '-q', '--track', '-b', branch, `origin/${branch}`]);
    else {
      await leadGit(['checkout', '-q', '--no-track', '-b', branch, `origin/${defaultBranch}`]);
      // A plain `git push` publishes the branch under its own name: the lead never needs
      // `push -u`, which writes .git/config from inside the sandbox.
      await leadGit(['config', `branch.${branch}.remote`, 'origin']);
      await leadGit(['config', `branch.${branch}.merge`, `refs/heads/${branch}`]);
    }
    await leadGit(['config', 'push.autoSetupRemote', 'true']);

    // 6. The lead's files.
    step = 'writing the lead files';
    // The checkout may have put anything at .claude, a symlink included.
    leadFolder(worktree, ['.claude'], { create: true });
    writeSettings(join(worktree, STATE_FILE), {
      role: 'lead',
      factory_url: factoryUrl,
      card_id: cardId,
      lead_id: lead.leadId,
      key: lead.key,
      label: lead.label,
      branch,
      repo,
      ...(prNumber !== undefined ? { pr_number: prNumber } : {}),
      default_branch: defaultBranch,
      plan_first: Array.isArray(card.pull?.labels) && card.pull.labels.includes('plan-first'),
      status: 'planning',
      tmux_session: tmuxSession,
      orchestrator_dir: orchestratorDir,
    });
    let repoFile = {};
    try {
      repoFile = readSettings(join(worktree, '.claude', 'agent-factory.md'))?.data ?? {};
    } catch {
      // A malformed repo file adds nothing.
    }
    const extraDomains = Array.isArray(repoFile.allowed_domains)
      ? repoFile.allowed_domains.filter((d) => typeof d === 'string')
      : [];
    const settings = leadSettings({
      factoryHost: new URL(factoryUrl).hostname,
      extraDomains,
      docker: repoFile.docker === true,
      home,
    });
    // Also in the folder, so a person's own `claude` there gets the same sandbox.
    writeAtomic(
      join(worktree, '.claude', 'settings.local.json'),
      `${JSON.stringify(settings, null, 2)}\n`,
    );
    const settingsFile = writeOwnedSettings(dataDir, lead.leadId, settings);

    const excludeFile = join(worktree, '.git', 'info', 'exclude');
    const exclude = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : '';
    const missing = EXCLUDES.filter((line) => !exclude.split('\n').includes(line));
    if (missing.length) {
      leadFolder(worktree, ['.git', 'info'], { create: true });
      writeAtomic(
        excludeFile,
        `${exclude}${exclude && !exclude.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`,
        0o644,
      );
    }

    const indexFile = join(orchestratorDir, '.claude', 'agent-factory', 'leads.json');
    let index = [];
    try {
      const parsed = JSON.parse(readFileSync(indexFile, 'utf8'));
      if (Array.isArray(parsed)) index = parsed.filter((p) => typeof p === 'string');
    } catch {
      // No index yet.
    }
    if (!index.includes(worktree))
      writeAtomic(indexFile, `${JSON.stringify([...index, worktree], null, 2)}\n`);

    // 7. tmux. The positional prompt after --permission-mode was checked to start the session with
    // it as the first message (Claude Code 2.1.346, tmux 3.7c).
    step = 'checking the lead folder is trusted';
    if (
      !ensureCloneTrust({
        home,
        clone: worktree,
        clonesDir,
        grant: orc.trust_clones === true,
        claudeConfigDir,
      })
    )
      throw trustNeeded(worktree);
    step = 'starting tmux';
    const env = leadEnv({ claudeConfigDir, ghConfigDir: emptyGhConfigDir(dataDir) });
    await exec(
      'tmux',
      [
        'new-session',
        '-d',
        '-s',
        tmuxSession,
        '-c',
        worktree,
        ...env,
        'claude',
        '--settings',
        settingsFile,
        '--permission-mode',
        'auto',
        FIRST_PROMPT,
      ],
      {},
    );
  } catch (e) {
    const reason = e?.blockReason ?? `launch failed: ${step}`;
    try {
      await rpcImpl(creds, 'cards.move', {
        agent: { leadId: lead.leadId, key: lead.key },
        cardId,
        lane: 'blocked',
        reason,
      });
    } catch (moveError) {
      throw fail(
        e?.blockReason
          ? `${reason} (could not block the card: ${moveError?.code ?? 'error'})`
          : `${e?.message ?? e} (${reason}; could not block the card either: ${moveError?.code ?? 'error'})`,
      );
    }
    throw fail(
      e?.blockReason
        ? `${reason} (the card is now blocked)`
        : `${e?.message ?? e} (${reason}; the card is now blocked)`,
    );
  }

  return { leadId: lead.leadId, label: lead.label, worktree, tmuxSession };
}

// Restarts a lead whose tmux session is gone, continuing its last conversation with a prompt
// to resume. Only the card's own, active lead is restarted (asked of Factory with the person's
// token): a parked lead (its PR closed) or a retired one (removed by a person, or left after its
// merge) never is; the result names its state. A lead folder with no conversation yet (it never
// started, e.g. waiting for trust) starts afresh with the first prompt, which is no crash. Two
// relaunches within an hour mean it crashed twice: nothing starts, and the orchestrator blocks
// the card. Only relaunches that start something are recorded, so the count clears an hour after
// the last one.
// The lead can write its own file, so nothing that grants trust or picks a path comes from it
// unchecked: the orchestrator (its folder given by the caller) supplies clones_dir and
// trust_clones, must list the lead folder in its leads.json, and the folder must be
// <clones_dir>/<owner>/<repo>/<tmux_session>. `worktree` is the lead's folder.
export async function relaunchLead({
  worktree,
  orchestratorDir,
  pluginRoot,
  dataDir,
  exec = defaultExec,
  rpcImpl = rpc,
  home = homedir(),
  claudeConfigDir = process.env.CLAUDE_CONFIG_DIR,
  now = Date.now(),
}) {
  if (!orchestratorDir || !isAbsolute(orchestratorDir))
    throw fail('The orchestrator folder must be an absolute path');
  if (!dataDir || !isAbsolute(dataDir))
    throw fail('The plugin data folder must be an absolute path (CLAUDE_PLUGIN_DATA)');
  if (!worktree || !isAbsolute(worktree)) throw fail('The worktree must be an absolute path');
  const orc = readSettings(join(orchestratorDir, STATE_FILE))?.data;
  if (orc?.role !== 'orchestrator') throw fail(`No orchestrator in ${orchestratorDir}`);
  let index = [];
  try {
    index = JSON.parse(
      readFileSync(join(orchestratorDir, '.claude', 'agent-factory', 'leads.json'), 'utf8'),
    );
  } catch {
    // No index: no leads.
  }
  if (!Array.isArray(index) || !index.includes(worktree))
    throw fail(`${worktree} is not a lead of the orchestrator in ${orchestratorDir}`);
  const file = join(worktree, STATE_FILE);
  const settings = readSettings(file);
  const data = settings?.data;
  const tmuxSession = data?.tmux_session;
  if (data?.role !== 'lead' || typeof tmuxSession !== 'string' || !TMUX_SESSION.test(tmuxSession))
    throw fail(`No lead in ${worktree}`);
  if (!validRepo(data.repo)) throw fail(`The lead in ${worktree} has no usable repo`);
  if (!LEAD_ID.test(String(data.lead_id)))
    throw fail(`The lead in ${worktree} has no usable lead id`);
  const clonesDir = clonesDirOf(orc, orchestratorDir, home);
  const repoDir = join(clonesDir, ...data.repo.split('/'));
  if (resolve(worktree) !== join(repoDir, tmuxSession))
    throw fail(`${worktree} is not the lead folder ${join(repoDir, tmuxSession)}`);
  if (await succeeds(exec('tmux', ['has-session', '-t', `=${tmuxSession}`], {}))) {
    return { tmuxSession, relaunched: false, crashedTwice: false };
  }
  // Is it still the card's working lead? Factory decides, not the lead file or the card's lane.
  const creds = loadCredentials(dataDir);
  if (!creds)
    throw fail(
      'No Factory credentials saved; start a Claude Code session with the plugin configured',
    );
  const card = await rpcImpl(creds, 'cards.get', { cardId: data.card_id });
  const leadState = card?.lead?.id === data.lead_id ? card.lead.state : 'retired';
  if (leadState !== 'active')
    return { tmuxSession, relaunched: false, crashedTwice: false, leadState };
  // The same trust check as a launch; an untrusted clone blocks the card and starts nothing.
  if (
    !ensureCloneTrust({
      home,
      clone: worktree,
      clonesDir,
      grant: orc.trust_clones === true,
      claudeConfigDir,
    })
  ) {
    const err = trustNeeded(worktree);
    if (card.lane === 'blocked') throw fail(`${err.message} (the card is blocked)`);
    try {
      await rpcImpl(creds, 'cards.move', {
        agent: { leadId: data.lead_id, key: data.key },
        cardId: data.card_id,
        lane: 'blocked',
        reason: err.blockReason,
      });
    } catch (moveError) {
      throw fail(`${err.message} (could not block the card: ${moveError?.code ?? 'error'})`);
    }
    throw fail(`${err.message} (the card is now blocked)`);
  }
  const fresh = !hasConversation(claudeConfigDir || join(home, '.claude'), worktree);
  const past = Array.isArray(data.relaunches)
    ? data.relaunches.filter((t) => typeof t === 'string')
    : [];
  const recent = past.filter((t) => {
    const age = now - Date.parse(t);
    return age >= 0 && age < HOUR_MS;
  });
  if (!fresh && recent.length >= 1)
    return {
      tmuxSession,
      relaunched: false,
      crashedTwice: true,
      leadState,
      cardId: card.id,
      lane: card.lane,
    };
  // The lead may have turned .claude into a link to somewhere else.
  leadFolder(worktree, ['.claude']);
  if (!fresh)
    writeSettings(
      file,
      { ...data, relaunches: [...past, new Date(now).toISOString()].slice(-KEEP_RELAUNCHES) },
      settings.body,
    );
  await rewriteLeadHelper(exec, worktree, pluginRoot, dataDir);
  // The launcher's own settings file for this lead; written again if it is gone (e.g. the plugin
  // data folder moved). Nothing in it comes from the lead's folder.
  let settingsFile = join(dataDir, 'leads', `${data.lead_id}.settings.json`);
  if (!existsSync(settingsFile)) {
    const factoryUrl =
      typeof orc.factory_url === 'string' && orc.factory_url
        ? normalizeFactoryUrl(orc.factory_url)
        : creds.factoryUrl;
    settingsFile = writeOwnedSettings(
      dataDir,
      data.lead_id,
      leadSettings({ factoryHost: new URL(factoryUrl).hostname, home }),
    );
  }
  const env = leadEnv({ claudeConfigDir, ghConfigDir: emptyGhConfigDir(dataDir) });
  // The prompt is claude's positional argument, so the restarted session acts on it at once
  // (checked with `claude --continue` on Claude Code 2.1.346, tmux 3.7c).
  const start = fresh
    ? ['--permission-mode', 'auto', FIRST_PROMPT]
    : ['--continue', '--permission-mode', 'auto', RESUME_PROMPT];
  await exec(
    'tmux',
    [
      'new-session',
      '-d',
      '-s',
      tmuxSession,
      '-c',
      worktree,
      ...env,
      'claude',
      '--settings',
      settingsFile,
      ...start,
    ],
    {},
  );
  return { tmuxSession, relaunched: true, crashedTwice: false, fresh, leadState };
}

const USAGE =
  'usage: launch-lead.mjs [--data-dir <dir>] <orchestratorDir> <cardId> <feature> | [--data-dir <dir>] --relaunch <orchestratorDir> <leadDir>';

async function main(argv) {
  const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  let args = argv;
  let dataDir = process.env.CLAUDE_PLUGIN_DATA;
  if (args[0] === '--data-dir') {
    if (!args[1]) throw fail(USAGE);
    dataDir = resolve(args[1]);
    args = args.slice(2);
  }
  if (args[0] === '--relaunch') {
    const rest = args.slice(1);
    if (rest.length !== 2 || rest.some((a) => a.startsWith('-'))) throw fail(USAGE);
    return relaunchLead({
      orchestratorDir: resolve(rest[0]),
      worktree: resolve(rest[1]),
      pluginRoot,
      dataDir,
    });
  }
  if (args.length !== 3 || args[0].startsWith('-')) throw fail(USAGE);
  const [orchestratorDir, cardId, feature] = args;
  return launchLead({
    orchestratorDir: resolve(orchestratorDir),
    cardId,
    feature,
    pluginRoot,
    dataDir,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2))));
  } catch (e) {
    console.error(`launch-lead: ${e?.message ?? e}`);
    process.exit(1);
  }
}

// A lead's settings: the sandbox and the never-allowed commands. The launcher writes them to a
// file of its own (`<plugin data>/leads/<leadId>.settings.json`), which the lead's claude starts
// with (`--settings`, above every settings file in the folder), and to the lead's
// `.claude/settings.local.json`.

import { homedir } from 'node:os';
import { join } from 'node:path';

const BASE_DOMAINS = [
  'github.com',
  'api.github.com',
  '*.githubusercontent.com',
  'registry.npmjs.org',
];

// Never allowed for a lead, so they are deny rules: a permission prompt in tmux would stall it.
// Leads call gh through the plugin's wrapper (`"<plugin>/scripts/gh-factory" "<data>" -- pr merge`),
// which a rule starting `gh` never matches; a leading `*` does (checked on Claude Code 2.1.346).
// gh-factory refuses these itself as well. Force-pushes: --force, --force-with-lease, -f and a
// +refspec, first or after other arguments. These match `git push …` as typed; other spellings
// (`git -C dir push -f`, an alias) get past them. Branch protection is the guarantee.
const DENY = [
  'Bash(git push --force*)',
  'Bash(git push --force-with-lease*)',
  'Bash(git push -f*)',
  'Bash(git push * --force*)',
  'Bash(git push * -f*)',
  'Bash(git push * +*)',
  'Bash(gh pr merge*)',
  'Bash(gh pr ready*)',
  'Bash(*gh-factory* pr merge*)',
  'Bash(*gh-factory* pr ready*)',
];

// The person's git and gh credentials and config: unreadable from the lead's shell commands
// (sandbox denyRead) and from its Read tool (deny rules; `~/` is the home folder).
const PERSON_CREDENTIAL_PATHS = [
  '.config/gh',
  '.git-credentials',
  '.ssh',
  '.netrc',
  '.config/git',
  '.gitconfig',
];
const DENY_READ = [
  'Read(~/.ssh/**)',
  'Read(~/.config/gh/**)',
  'Read(~/.git-credentials)',
  'Read(~/.netrc)',
  'Read(~/.config/git/**)',
  'Read(~/.gitconfig)',
];

// extraDomains: the repo file's `allowed_domains`. docker: the repo file's `docker`; only `true`
// lets Docker commands run outside the sandbox (Docker can't run inside it, and outside it can
// read the person's files). The lead's clone (with its .git) is its own working folder, so nothing
// else needs writing but the npm cache (`<home>/.npm`). home also locates the person's
// credential files.
export function leadSettings({ factoryHost, extraDomains = [], docker = false, home = homedir() }) {
  const domains = [
    ...new Set(
      [...BASE_DOMAINS, factoryHost, ...extraDomains].filter((d) => typeof d === 'string' && d),
    ),
  ];
  return {
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      ...(docker === true ? { excludedCommands: ['docker *', 'docker compose *'] } : {}),
      network: { allowedDomains: domains },
      filesystem: {
        allowWrite: [join(home, '.npm')],
        denyRead: PERSON_CREDENTIAL_PATHS.map((p) => join(home, p)),
      },
    },
    permissions: { deny: [...DENY, ...DENY_READ] },
  };
}

// Run by the root package.json's `prepare` (npm install, npm ci): points git at .githooks so the
// pre-push lint runs. It leaves a core.hooksPath set in any scope alone (husky, a global or company
// hooks folder), and does nothing unless this package is the top of a git checkout (a Docker build
// has no .git; a copy vendored inside another repo must not configure that repo). Never fails.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';

const git = (...args) => {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
};

const top = git('rev-parse', '--show-toplevel');
if (top && realpathSync(top) === realpathSync(process.cwd())) {
  const current = git('config', '--get', 'core.hooksPath') ?? '';
  if (current === '') git('config', 'core.hooksPath', '.githooks');
  else if (current !== '.githooks')
    console.error(`pre-push lint not installed: core.hooksPath is already ${current}`);
}

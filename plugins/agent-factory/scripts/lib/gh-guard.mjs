// The gh calls gh-factory never makes for a lead: merging a pull request or marking it ready,
// through `gh pr` or the API. A person always does both. Defence in depth: the real guarantee is
// branch protection requiring a person's review.

const PR_REFUSED = new Set(['merge', 'ready']);
// REST: the merge endpoint, the repo merges endpoint.
const MERGE_PATH = /\/pulls\/\d+\/merge\b|\/merges?\b/i;
const PULLS_PATH = /\/pulls\b/i;
// GraphQL mutations that merge, auto-merge or mark ready.
const MUTATION =
  /\b(mergePullRequest|enablePullRequestAutoMerge|markPullRequestReadyForReview|mergeBranch)\b/;

// The positional arguments (not flags) of a gh command line, in order, each with whether it
// directly follows a flag without `=` (so it may be that flag's value, as in `--repo o/r`).
const positionals = (args) =>
  args.flatMap((a, i) =>
    a.startsWith('-') ? [] : [{ word: a, afterFlag: i > 0 && /^-[^=]*$/.test(args[i - 1]) }],
  );

// The command words: positionals that aren't a flag's value. Both readings of an ambiguous
// position are checked, so a value can't hide a subcommand.
function commandWords(args) {
  const all = positionals(args);
  return [all.filter((p) => !p.afterFlag).map((p) => p.word), all.map((p) => p.word)];
}

function usesPut(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === '-X' || a === '--method') && /^put$/i.test(args[i + 1] ?? '')) return true;
    if (/^(-X|--method=)put$/i.test(a)) return true;
  }
  return false;
}

// A one-line reason when `args` (gh's arguments) must be refused, else null.
export function refusedGhCall(args) {
  const readings = commandWords(args);
  for (const words of readings) {
    if (words[0] === 'pr' && PR_REFUSED.has(words[1]))
      return `gh pr ${words[1]} is for a person, never a lead`;
  }
  if (readings.some((words) => words[0] === 'api')) {
    if (args.some((a) => MERGE_PATH.test(a)))
      return 'gh api calls to a merge endpoint are for a person, never a lead';
    if (usesPut(args) && args.some((a) => PULLS_PATH.test(a)))
      return 'gh api PUT on a pull request is for a person, never a lead';
    if (args.some((a) => MUTATION.test(a)))
      return 'gh api mutations that merge or mark a pull request ready are for a person, never a lead';
  }
  return null;
}

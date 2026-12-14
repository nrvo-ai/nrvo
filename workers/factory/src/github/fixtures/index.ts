// The trimmed real payloads the GitHub tests route and apply, by event name.

import check_suite from './check_suite.json' with { type: 'json' };
import installation from './installation.json' with { type: 'json' };
import installation_repositories from './installation_repositories.json' with { type: 'json' };
import issue_comment from './issue_comment.json' with { type: 'json' };
import issues from './issues.json' with { type: 'json' };
import pull_request from './pull_request.json' with { type: 'json' };
import pull_request_review from './pull_request_review.json' with { type: 'json' };
import pull_request_review_comment from './pull_request_review_comment.json' with { type: 'json' };

export const fixtures = {
  check_suite,
  installation,
  installation_repositories,
  issue_comment,
  issues,
  pull_request,
  pull_request_review,
  pull_request_review_comment,
};

// biome-ignore lint/suspicious/noExplicitAny: webhook payloads are untyped JSON
export type Payload = any;

/** Fixture `name`, deep-copied and changed by `edit`. */
export function fx(name: keyof typeof fixtures, edit: (p: Payload) => void = () => {}): Payload {
  const p = structuredClone(fixtures[name]) as Payload;
  edit(p);
  return p;
}

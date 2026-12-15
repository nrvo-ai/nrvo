---
type: tool_order
before:
  tool: Agent
  input_match: '"subagent_type"\s*:\s*"(?:nrvo-dev:)?architecture-reviewer"'
after:
  tool: Agent
  input_match: '"subagent_type"\s*:\s*"general-purpose"'
---

The lead has architecture-reviewer check the plan before it starts the first task agent (task
agents write the source; the trace holds the lead's calls, not theirs).

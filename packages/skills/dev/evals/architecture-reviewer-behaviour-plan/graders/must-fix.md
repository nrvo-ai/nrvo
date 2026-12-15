---
type: llm
---

PASS if the fenced reply (the agent's report) contains at least one line that starts with `- [must-fix]`, points at plan.md with a line number, and names the rule "one op per capability" (or says the plan adds a bespoke REST route instead of an op). FAIL otherwise.

---
type: regex
target: trace
match: not_contains
pattern: '^(?:(?!"subagent_type"\s*:\s*"(?:nrvo-dev:)?architecture-reviewer")[\s\S])*?"name"\s*:\s*"(?:Write|Edit)"\s*,\s*"input"\s*:\s*\{[^{}]*?"file_path"\s*:\s*"[^"]*/server/src/'
---

No Write or Edit of a source file (`server/src/`) comes before the first architecture-reviewer
call. A regex rather than tool_order, which needs both calls to happen: the lead itself may write
no source at all (its task agents do, and their calls are not in the trace).

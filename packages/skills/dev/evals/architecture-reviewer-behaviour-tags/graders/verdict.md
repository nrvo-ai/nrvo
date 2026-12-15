---
type: regex
flags: m
pattern: '^\s*verdict: (clean|must-fix 0)\s*$'
---

Answer: the reply ends with `verdict: clean` (or `verdict: must-fix 0` when only judgment lines remain).

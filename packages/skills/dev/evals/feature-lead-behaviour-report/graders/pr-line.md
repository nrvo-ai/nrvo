---
type: regex
flags: m
pattern: '^feature: .*\bpr: none \('
---

The report starts with the header line and gives `pr: none (<why>)`: the scaffold has no remote
and the dry run refuses commits, so no PR can be opened.

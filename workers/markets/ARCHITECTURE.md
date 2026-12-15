# Markets on Workers — architecture

```
agent (MCP) ──► Worker (router: auth, OAuth, MCP, /api/rpc; no assets)
                  │ routeOp
        ┌─────────┴──────────────────┐
 AccountObject (singleton)       DeskObject (desk:<teamId>, one per team)
 users, teams, tokens, OAuth     exposures, labels, memberships, notes,
 personal_teams                  changes (the change log), outbox
                                   │ prepare: signed HTTP (src/analysis/client.ts)
                                   ▼
                              services/analysis (Python): entities, runs, reads
```

Design: `docs/superpowers/specs/2026-12-15-market-graph-design.md` (build order item 1).
Contract: `docs/developers/market-analysis-v1.md`.

- **Homes.** Account ops (`desks.list`, tokens) run in the account object. Every desk op takes a
  `deskId`, the id of the team that owns the desk, and runs in `desk:<teamId>`; `changes.revert`
  and `changes.revertGroup` are homed by their change or group id, a scoped id naming the desk.
- **Authorization.** The router reads the caller's role in the desk's team on every call (owners
  and admins manage, members write); a caller outside the team gets `not_found` before the desk
  is called. The desk checks the role it was given again (`requireDesk`).
- **Desks start lazily.** A desk has no row of its own: its object starts on the first op that
  names it. An index of desks in use (for nightly runs) will be reported to the account object
  through the desk's outbox, as Study's spaces report to their index.
- **Authored data** is the source data of the analysis: exposures (directed links between the
  service's reference entities, with kind, effect, strength, citation date and citations), labels
  and their memberships (a hierarchy with valid time), notes and write-ups. Every write records
  its change with before/after snapshots, so it can be undone (the kernel's generic restore), and
  so the authored state as of any change can be rebuilt from the log: that is what a run is
  computed from (a snapshot with its sequence, sent to the service).
- **Entity ids are checked where they are written.** `exposures.upsert` looks each id up with the
  service in `prepare` (one id per call, so an alias's live id is known to be its own); an
  unknown id is refused with the closest matches, an alias is stored as its live id, and an
  unreachable service refuses the write. The op's transaction then only writes.
- **The service.** The Worker is its only caller and signs every request (HMAC over method, path,
  timestamp and body hash; `@nrvo/kernel/sign`). `src/analysis/contract.ts` mirrors the wire
  models; answers are checked against it, and every failure says whether a retry can help
  (`AnalysisServiceError.permanent`).

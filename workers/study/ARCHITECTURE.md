# Study on Workers — architecture

```
browser / agent ──► Worker (router: auth, OAuth, MCP, /api/rpc, assets)
                      │ routeOp
          ┌───────────┴───────────────┐
   AccountObject (singleton)      SpaceObject (space:<id>, one per space)
   users, teams, tokens, OAuth    spaces (one row), jobs, changes, outbox
   personal_teams, spaces_index ◄─ outbox: space.indexed / space.updated
```

- **Homes.** Account ops (me, teams, tokens, `spaces.list`, `spaces.create`) run in the account
  object. Ops on a space (`spaces.get/update/proposeSource`, `changes.*`, `jobs.list`) run in the
  space's object. `changes.revert` is homed by its change id, which names the space.
- **Authorization.** The router reads the caller's role in the space's team (from the index) on
  every call; owners and admins manage, members write. Missing access answers `not_found`.
- **Creating a space** is two steps: the index row (in the account's transaction: the code's
  uniqueness holds even under a race), then the space object, started after the commit; once it
  answers, the account marks the row initialized before the create answers. The space object
  also enqueues `space.indexed`, which redelivers the same record until it lands. A failed start
  leaves an uninitialized row that the same create finishes.
- **The index's copy of a space** is what `spaces.list` returns; the space object sends a fresh
  copy on every change (outbox, delivered after the op and retried with backoff), so a list read
  right after a change normally sees it.

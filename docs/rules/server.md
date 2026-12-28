---
paths:
  - "apps/server/**"
---

# The server

- Every Postgres query that touches workspace data filters by membership
  (`memberWorkspaces` in `apps/server/src/lib/workspaces.ts`).
- Open connections to Postgres with `connect` in `src/db/connect.ts`, never with `postgres()`: one that
  is cut off could otherwise stop the server, or answer a query with nothing, over which a device drops its
  change. A query can send and read `text[]` and `uuid[]`. An array of another type arrives as text, so
  cast it. `sql.reserve()` never answers. A test that hands its own client to the server's code opens it
  the same way. `connect.ts` uses inner parts of the `postgres` package, so after an upgrade
  `db/client.test.ts` and `routes/lostQueries.integration.test.ts` must pass.
- Task rows held together are locked in id order (`lockTasksInOrder` in `lib/taskWrites.ts`),
  before any webhook is queued.
- Answer a `txid` only for a transaction that the shape will stream, or a device keeps its change over
  newer rows while it waits. In a shape filtered by `user_id` alone (reminders, comment reads,
  notifications) Electric leaves out a write that changes no synced column, so answer
  `{ txid: null }`. In one with a subquery it streams them all, which projects and statuses rely on
  (ADR 0002): do not make those answer null.
- A write that is sent again is answered with the `appliedTxid` that made the change, read from a row's
  `xmin` (`lib/lastWriter.ts`). So never write a synced row, `task_activity` or `structure_activity`
  inside a savepoint (a nested `tx.transaction`), and in a shape filtered by `user_id` alone skip a
  write that changes no synced column: neither streams (ADR 0002). Add a new write route to
  `routes/replays.integration.test.ts`, also to its part on a first copy that arrives after a newer change
  (`sync.md`).
- Give every 4xx to a client's write an `error` in its JSON body. Devices keep retrying a change that
  was refused without one, and it holds up the changes after it (ADR 0003). Add a new write route to
  `routes/writeRefusals.integration.test.ts`.
- A task update that changes nothing must skip the `UPDATE` and answer `{ txid: null }`.
- Attached files are untrusted: serve them only through `attachments/response.ts`, and open them only
  through `attachments/media.ts`, which hold the limits of ADR 0025. Move one on disk only under its
  lock (`lockFile` in `attachments/writes.ts`).
- `mcp/grant.ts` maps every MCP tool to the access tier it needs (`TOOL_ACCESS`) and narrows
  reads and writes to the agent's projects. A new tool needs its entry there.
- The production server sends a content security policy (`lib/securityHeaders.ts`) that
  Vite's dev server does not. A script, frame or request to another origin works in
  development and is blocked in production until the policy allows it.
- The first signup becomes admin. Further signups need invites (`REGISTRATION=closed`, the
  default; ADR 0018). Dev stacks set `REGISTRATION=open`.
- The server stops within 8 seconds, as Docker kills it after 10. Work that runs outside a request is
  started and stopped in `index.ts`: at the signal if the next start finds what is left of it in the
  database, and only after the last requests if they hand it something that is kept nowhere. It may be cut
  off at any moment all the same.
- `./scripts/dev.sh generate` makes the migration for an edit to `src/db/schema.ts`. Commit the
  generated SQL and journal. Only one agent changes the schema at a time (Drizzle migrations are
  numbered; see `WORKTREES.md`).
- Before changing backups, read `docs/backups.md`.

Maps of the code: `docs/code/webhooks.md`, `github.md`, `agents.md`, `reminders.md`,
`activity.md` and `attachments.md`.

---
paths:
  - "apps/server/**"
---

# The server

- Every Postgres query that touches workspace data filters by membership
  (`memberWorkspaces` in `apps/server/src/lib/workspaces.ts`).
- Task rows held together are locked in id order (`lockTasksInOrder` in `lib/taskWrites.ts`),
  before any webhook is queued.
- Electric streams an update for any write to a row, even one that changes no synced column.
  A task update that changes nothing must skip the `UPDATE` and answer `{ txid: null }`.
- `mcp/grant.ts` maps every MCP tool to the access tier it needs (`TOOL_ACCESS`) and narrows
  reads and writes to the agent's projects. A new tool needs its entry there.
- The production server sends a content security policy (`lib/securityHeaders.ts`) that
  Vite's dev server does not. A script, frame or request to another origin works in
  development and is blocked in production until the policy allows it.
- The first signup becomes admin. Further signups need invites (`REGISTRATION=closed`, the
  default; ADR 0018). Dev stacks set `REGISTRATION=open`.
- `./scripts/dev.sh generate` makes the migration for an edit to `src/db/schema.ts`. Commit the
  generated SQL and journal. Only one agent changes the schema at a time (Drizzle migrations are
  numbered; see `WORKTREES.md`).
- Before changing backups, read `docs/backups.md`.

Maps of the code: `docs/code/webhooks.md`, `github.md`, `agents.md`, `reminders.md` and
`activity.md`.

# 0011: Whole-server backups and restore

Status: accepted (2026-10-15)

Port Catch ADR 0012's design: streaming ZIP64 archives of a custom-format Postgres dump
plus a checksummed manifest, scheduled/manual/update/pre-restore/upload kinds with separate
retention, admin-only settings/API, expiring download tickets, and a shipped CLI for recovery.
Schedules live beside backups, not in the database. Sessions are excluded; the in-app
initiating admin's session is retained if their account survives the restore.

Restore validates first, loads/migrates a scratch database, then truncates/refills existing
live tables atomically. Their Electric identities survive and truncation causes refetch.
MCP tokens and their replay records are excluded from restored data, as are webhooks and
their delivery queue ([ADR 0015](0015-webhooks.md)), and GitHub connections and their delivery
IDs ([ADR 0017](0017-github-integration.md)). The MCP change feed
retains restored history, re-stamps its transaction IDs in the live cluster, and invalidates
pre-restore cursors. See [ADR 0014](0014-mcp-server.md).

API requests pause with 503/Retry-After except health; queued writes retry. Uploaded SQL is
loaded without superuser host access. A live schema or archive from unknown newer migrations
is refused. A pre-restore backup protects the current data. It is made once the archive has loaded, so that
restores that fail do not push out those from before restores that worked. One that is undone
deletes it again, unless the live tables were migrated on the way.

A restore refuses to start without free space for ten times the database, because a full disk stops
Postgres for everyone. About half of that is what Postgres logs and sets aside for Electric, and
comments and activity are written twice to re-stamp them. The figure is measured, not derived:
`docs/backups.md` has the table, to be measured again when the way rows are restored changes. The
server asks Postgres which disk it is on, as Catch's does, and where nothing tells, it asks for all of
the room on the disk with the backups: refusing a restore is better than stopping Postgres. It keeps
checking while the backup loads, as the size a backup claims can be wrong, and backups from releases up
to 0.5.4 claim none. Those are judged by their rows, counted as text, and not by this server's own
database, which says nothing about them.

A scratch database is in use while a session of its restore is there: the one that has its name, or any
to it. An idle one of a pooler, or someone else's, does not count, or a leftover copy of everyone's data
would stay.

Startup backs up before pending migrations or release changes and fails closed when that
backup fails, unless explicitly opted out. What it has to remember between starts is beside the backups:
the release in `.last-version` (`unreleased` for an image without one), where the first releases with backups keep it too, so that going back to one
of them and forward again counts as updates, and the rest in `update.json`. PostgreSQL 17 client tools ship in both dev and
production images. Host helpers use the same CLI and target a single application service.

Throw differs only where its model requires it: archive format `throw-backup`, and users/tasks display counts. It
cannot restore Catch archives. The app cannot always determine the storage device of
Postgres, so the page conservatively asks operators to verify disk separation rather than claim
that a mount survives disk failure. Backups are unencrypted and require off-server copies.
Only one app process manages a directory; host operations must not overlap its jobs.

Archives hold attachments' originals since format version 2 ([ADR 0025](0025-attachments.md)).
Version 1, the database and manifest alone, still restores. Backups made before an update or a
restore leave files out, as neither removes any.

No synced tables, queued-write formats, collection schemas or protocol constants change.
The server admin role already exists. New backup routes are protocol-gated; plain download
links instead require an expiring signed ticket and a current server-admin check. That one
read-only route is mounted before the gate because a browser download cannot send headers.
A ticket names one file and expires a minute after it is issued, just before its link opens;
it is not one-use, so a browser can retry the download. The app's request log replaces it
with `redacted`. A reverse proxy's access log may still record it until it expires.

# Server backups

Admins can make, download, upload, restore and schedule whole-server backups in Settings >
Server backups. The first account is the server administrator. Workspace ownership does
not confer server administration. Every backup route checks the server role; downloads use
short-lived signed tickets checked against the current admin role.

The port follows Catch's ADR 0012. See [ADR 0011](decisions/0011-server-backups.md). [Attachments](#attachments) are covered too. The entire database is covered, including
accounts, workspaces, projects, statuses, tasks, subtasks, counters, tags and activity tables
when present. No allowlist of application tables needs updating for new features.

## Format and storage

`throw-backup-<UTC date>_<time>-<kind>.zip` contains `database.dump` (Postgres custom format),
`attachments/<id>` for each file and `manifest.json` (format/version, creating release, newest migration, display counts,
secret fingerprint and SHA-256/size of every file). ZIP64 and streaming avoid memory/4 GiB
limits. Verification rejects unexpected members, damaged checksums, and Catch archives.
Any unzip tool can read it; `pg_restore` can read the dump independently of Throw.
Sessions, MCP tokens and the agents each shared token may act as, OAuth grants, codes, access and refresh tokens, pending consent requests,
registered OAuth clients, MCP structure replay records, webhooks with their delivery queue and quiet mode,
Settings' record of what agents changed about webhooks and agents, and GitHub connections with their delivery IDs, the projects bound to them and the projects' GitHub
status rules are excluded, including when restoring a dump that contains them. After a restore,
reconnect OAuth clients, issue fresh MCP tokens, recreate webhooks for the clients you want to
reconnect, and connect the workspace's repositories to GitHub again, bind their projects and
choose their status rules (updating each webhook's URL and secret on GitHub). Task links,
releases and release bindings are kept.
Backups also retain personal reminders, reminder settings, the server VAPID key and browser
subscriptions. A holder of the archive can use those keys to send notifications to subscribed browsers.
Invite hashes and claim history are restored as of backup time. An unexpired link used or
revoked since the backup may work again. Revoke it after restore if needed.
Task, comment and board structure history retain their attribution. Restore invalidates
saved MCP change cursors, so reconnecting clients need to read the board again or start a
[time-based catch-up](decisions/0014-mcp-server.md#change-feed).

Backups are **not encrypted** and include password hashes and everyone's data. Files are
owner-only. Keep credentials and backup copies securely off the server and test restores.
The `.env`, TLS/proxy configuration and `schedule.json` are not part of the database dump.

| Kind | Trigger | Retention |
| --- | --- | --- |
| `manual` | App or host CLI | Until deleted |
| `scheduled` | Daily local time + IANA zone; catches up after downtime | 7 by default; configurable 1–365 |
| `update` | Before a new release or pending migrations | `UPDATE_BACKUPS_KEPT`, default 10 |
| `pre-restore` | Just before replacing live data | 3 |
| `upload` | Verified imported archive | Until deleted |

Retention is independent per kind. Manual backups cannot be evicted by the daily schedule.
Schedules live beside backups and survive database restore. A failed scheduled attempt is
reported and retried the following day, rather than every minute. A server that was off at the
scheduled time makes the backup when it starts, also when that is after midnight. Only one app process may
manage a given backup directory; host CLI operations must not overlap app backup/restore jobs.

Standalone Compose mounts `backup_data` at `/data/backups`. Set `THROW_BACKUPS_MOUNT` to an
existing directory on another disk, writable by the container's node user (UID 1000), to
survive losing the database disk. The settings page conservatively says that disk isolation
must be verified by the operator: the app cannot inspect a remote Postgres server's disk.
Without a mount, backups die with the container and the page warns. The CLI refuses creating
such ephemeral backups unless explicitly told `--allow-ephemeral`.

```dotenv
THROW_BACKUPS_MOUNT=/mnt/backups/throw
```

Copy completed archives elsewhere with rsync/restic or another operator-managed tool;
exclude `.tmp/`. Scheduled backups and download copies are the path to off-server retention.

## Attachments

`manual` and `scheduled` backups hold every attachment's original. Previews are left out and made
again when someone opens one. `update` and `pre-restore` backups hold the database alone.

Each scheduled backup is a full copy of the files, so the default of 7 needs about seven times
their size, plus the same again while one is being written. Lower the number kept in Settings, put
backups on a larger disk, or set `BACKUP_ATTACHMENTS=false` (`THROW_BACKUP_ATTACHMENTS` in the
combined example) and copy the attachments volume yourself. `create --no-attachments` leaves the
files out of one backup.

A restore adds the files the server lacks and overwrites none. It is refused before anything
changes when the server has nowhere lasting to keep them ([deployment](deployment.md#attachments))
or too little space. `restore --no-attachments` restores the database alone. Files removed in the
last seven days are still on the server and come back with the rows that name them, which is what
lets a database-only backup undo a bad update. The CLI prints how many attachments ended up without
a file.

A backup made while files are missing, as when their volume was left out of the Compose file, still
succeeds: the rest of the data needs it. The log and the CLI say how many are missing. Such a backup
does not push out the newest one that has every file, which stays beyond the number kept until a
whole one replaces it.

Backups from releases before attachments restore as they always have. Those releases refuse a backup
made by this one, even one without files, as made by a newer version.

## Updating and recovery

Before startup migrations, the server creates an update backup when migrations are pending
or the release is not the one that last started (`update.json`, beside the backups). An update that
cannot start gets one backup a day, however often the server restarts. Failure prevents migration/startup.
A table that something else keeps locked for a minute fails any backup or restore. `UPDATE_BACKUPS=false`
is an explicit opt-out. `POSTGRES_MAJOR=17` in the Dockerfile tracks Compose's Postgres major:
changing Postgres requires matching client tools. Image rollback alone cannot undo migrations.

Copy `scripts/backup.sh` and `scripts/update.sh` next to the deployment's Compose file; both
also work from the checkout. Set `THROW_COMPOSE_DIR` if it is elsewhere. For the combined
stack, pass `THROW_APP_SERVICE=throw`; standalone defaults to `app`.

```bash
./backup.sh create
./backup.sh list
./backup.sh inspect <backup-name>
./backup.sh export <backup-name> [destination.zip]
./backup.sh import <file.zip>
./backup.sh restore <backup-name-or-file.zip>   # confirmation required; -y for automation
./backup.sh prune --kind manual --keep 5
./update.sh                                  # backup first, pull/recreate only this app
./update.sh --skip-backup                     # explicit recovery opt-out
# Combined deployment:
THROW_APP_SERVICE=throw ./backup.sh create
THROW_APP_SERVICE=throw ./update.sh
```

The helper backs up with the old image before replacing it; startup recognizes a fresh
update backup and avoids duplicating it. Helpers update/restart only the chosen application;
shared Postgres and Catch remain running. Start new deployments/dependencies with Compose
as documented in [Deployment](deployment.md), rather than with the update helper.

A restore verifies the archive, refuses unknown future migrations or a live schema
ahead of the running code, and loads/migrates the dump into a scratch database. Once that has
worked it puts attachments' files in place, makes a pre-restore safety backup, and
truncates/refills live tables in one transaction. The
tables and their Electric publication identity survive; truncation invalidates shapes so
devices refetch. A failure before commit leaves live data unchanged, and older safety backups with it.

It needs free space for a while: five to six times the size of the database, plus the attachments
that the server lacks. It does not start without that. The app sees the backups' disk, and the attachments' if that
is another, but not the database's own. If the server is stopped halfway, the data is as it was before, or all
of the backup's. The next start removes the scratch database, and the intermediate files in `.tmp/`
go within hours. The server answers API
requests with 503/Retry-After while restoring, except health, and the outbox retries later.
All users' state is rolled back. Queued device writes can apply after restore. The initiating
admin's session is put back if that account exists; others sign in again.

The database role needs `CREATEDB` and table ownership. A superuser connection creates a
restricted temporary role to load untrusted uploaded SQL. A role with dangerous host-file,
program-execution or role-creation privileges but without superuser is refused. The combined
example uses plain CREATEDB/REPLICATION owners and withholds cluster administration credentials.
With such an owner there is no sandbox role, so an uploaded backup's SQL runs with the owner's
rights, and one written to do harm could change or destroy Throw's live database before anything
is checked. **Restore only files you trust.**
Replicating apps still share a trusted cluster; use separate stacks for stronger isolation.

The host restore stops only the app and runs the shipped CLI in a one-off container, so it
also works when the server cannot boot. Back up the `.env` separately and preserve
`BETTER_AUTH_SECRET` when moving servers. Start the same/newer image on the new server,
import/restore a backup, then sign in. A different secret invalidates prior signed sessions.

### Going back after a bad update

Prefer restoring a pre-update backup with the current image, allowing its migrations to
run forward. To return to an older image, give it an empty **Throw database**, because an
older image cannot safely restore into a newer schema.

In a standalone Throw stack, stop it and remove only that project's Postgres and Electric
volumes after exporting backups elsewhere; keep its backup and attachments volumes. Confirm actual names
with `docker compose config --volumes` and `docker volume inspect`. Pin the old image,
start it on the empty database, and restore the pre-update archive.

**Never delete the shared Postgres volume in the combined deployment.** Stop `throw` and
`throw-electric`, keep Catch running, and use the cluster administrator to drop/recreate
only the `throw` database with owner `throw`. Inspect `pg_replication_slots` and drop only
inactive Throw slots (`database = 'throw'`) if needed. Remove only the combined project's
`throw_electric` volume, pin the older Throw image, start those two services, then run
`THROW_APP_SERVICE=throw ./backup.sh restore <pre-update-archive>`. Retain the backup and
attachments volumes and all Catch volumes. Database/volume deletion is destructive: verify exports and targets
before performing it.

Development uses `./scripts/dev.sh backup <command>` against the worktree's database and
ignored `.backups/`. Dev disables automatic pre-update backups; production does not.

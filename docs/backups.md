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
scheduled time makes the backup when it starts, also when that is after midnight. One that was
[cut off](#a-backup-or-restore-that-is-cut-off) is tried once more. Turning the schedule on,
or moving its time, starts it the next time that time comes, unless that day's has run already. That also
goes for a backup that is only about to begin when the schedule is changed, and for one that is cut off after the
change. Only one app process may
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
or the release is not the one that last started. An update that
cannot start gets one backup a day, however often the server restarts, or one every 15 minutes if a release up to
0.5.4 ran last: those do not note when they change the data. Failure prevents migration/startup.
Every start notes the release (`.last-version`, `unreleased` for an image without one) and the time (`update.json`)
beside the backups, also with these backups turned off, so that a later update does not take an older backup for its
own. An empty `.last-version`, as releases up to 0.5.4 can leave on a full disk, counts as another release.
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

If replacing the rows fails, they are all back as they were and the pre-restore backup is deleted
again, so that it does not push out an older one. It stays if the connection to Postgres was lost, or
if the restore had to migrate the live tables first: it is then the only copy from before that. The log and
the CLI name it.

#### A backup or restore that is cut off

A server that is stopped waits up to 8 seconds for a backup or restore. After that, or when it is
killed, a backup leaves no archive, only files in `.tmp/`.

The next start makes a scheduled backup that was cut off, and one that was only about to begin. It first removes
what the cut-off one left in `.tmp/`, which can be as large as two backups. If the second try is cut off too, as
when the backup itself takes more memory than the server has, the next one is made the next day. When the next
day's is due by the time the server starts, only that one is made. An archive that was finished just before the
server was killed counts as made, unless it cannot be opened. `schedule.json` keeps track of this. While the server
cannot write there, it makes no second try.

If a restore is stopped halfway, the data is as it was before, or all
of the backup's. The next start or restore removes the scratch database, and the intermediate files in `.tmp/`
go within hours. If its connection was cut off, Postgres takes up to a minute to let go of the tables, and until
then the scratch database counts as in use and stays. A restore holds a connection by its name and others to it, so
that losing one of them does not give it away to another server that looks for leftovers. So the server looks five times, a minute apart, after it
starts and after each restore of its own, and never while a backup or restore runs. A time that it cannot
reach Postgres does not count, one that Postgres refuses does. A restore whose connection is closed on the way ends within
a minute, mostly within seconds, and says that it failed. The server answers API requests with 503/Retry-After while restoring, except
health, and the outbox retries later.
All users' state is rolled back. Queued device writes can apply after restore. The initiating
admin's session is put back if that account exists; others sign in again.

#### Room for a restore

A restore needs free space for a while: ten times the size of the database, plus the backup's dump, the
pre-restore backup (counted as the size of the database), the attachments that the server lacks and 32 MB that
always stay free. It does not start without that. While the backup loads, and once it has, it checks that there is
room for the rest, and stops otherwise, before it changes anything. The message names all that has to be free on the
disk that is short to start again, with what the restore had used by then. Logs and other text that repeats itself
can take more room written out than ten times the database, so the restore first counts the dump's rows as text,
without writing anything, and asks for that where it is more. Most of the room
is not for copies of the data but for Postgres's log (`pg_wal`), which it keeps until Electric has read it, and
for what it sets aside for Electric (`pg_replslot`). Comments and activity take the most, because a restore
writes each of those rows twice.

Measured with Postgres 17 and Electric 1.8.1 running, at the fullest, besides the dump and the pre-restore backup:

| Database | In all | After the backup was loaded |
| --- | --- | --- |
| Activity (59 MB) | 9.2 times its size | 7.4 times |
| Short comments and activity (56 MB) | 8.8 | 7.1 |
| Pasted logs in descriptions (24 MB) | 7.0 | 5.2 |
| Long comments (61 MB) | 5.8 | 4.1 |
| Images: project icons and link previews (60 MB) | 5.3 | 3.4 |
| Long descriptions (85 MB) | 4.8 | 3.0 |

It asks for 10 times, and then 8. These figures count all that Postgres logged, though it reuses some log files, and
its memory for Electric's changes was set low, so that small databases spill to disk as large ones do.

Postgres takes most of that room, on its own disk. The server asks Postgres which machine and disk it is on, and
counts its share there if the backups or the attachments are on that disk too. If neither is, for example with
Postgres on another machine, only the files written on this side count: four times the size of the database, the
dump and the pre-restore backup. Whether Postgres has room for the rest, about nine times, is then for you to
check. The server can only find out as a superuser, like the database user of the standalone Compose file, and with
the data and the backups on ordinary disks rather than network shares. Otherwise, as in the combined example, it
takes Postgres to be on the disk with the backups, and asks for all of the room there.

Backups from releases up to 0.5.4 do not say how large their database is, and neither the dump nor this server's own
database tells. A restore of one asks for the size of its rows as text, which it writes out once, and then measures
the database as it loads. If it stops, the message says "between" two amounts: the first is certainly needed, and the
second is enough for any data. Measured, on disk once loaded, beside the 10 MB of an empty database:

| Rows | Text, compared to the dump | On disk, compared to the text |
| --- | --- | --- |
| Small, with many indexes (activity, read marks, tags, relations) | 1.7 to 3.1 times | 1.2 to 1.8 times |
| Images | 1.3 to 1.7 | 0.6 to 1.1 |
| Long comments and descriptions | 5 | 0.4 |
| Pasted logs | 10 | 0.2 |
| One phrase over and over | 106 | 0.04 |

The database role needs `CREATEDB` and table ownership. A superuser connection creates a
restricted temporary role to load untrusted uploaded SQL. A role with dangerous host-file,
program-execution or role-creation privileges but without superuser is refused. The combined
example uses plain CREATEDB/REPLICATION owners and withholds cluster administration credentials.
With such an owner there is no sandbox role, so an uploaded backup's SQL runs with the owner's
rights, and one written to do harm could change or destroy Throw's live database before anything
is checked. **Restore only files you trust.**
Replicating apps still share a trusted cluster; use separate stacks for stronger isolation.

Backups and restores also work when `DATABASE_URL` goes through a pooler such as PgBouncer, in session mode. In
transaction mode their settings, such as giving up on a lock after a minute, would end up on the app's connections.
As a superuser, a restore makes a role of its own. A pooler with a fixed list of users turns that away, and the
restore stops before it changes anything: use a `DATABASE_URL` that goes to Postgres itself.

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

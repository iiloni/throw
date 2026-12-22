# 0023. Personal activity notifications

Status: accepted.

## Context

An agent can post a reply and move a task while its owner is away. Even in a solo
workspace those are someone else's actions. A member needs to catch up once across
devices, with one place to return to per task. Task history already records individual
changes ([ADR 0006](0006-activity-log.md)). Reconstructing an inbox from history would
lose the reader's settings at the time of each change and include refused writes.

## What counts

The server adds notifications in the transaction that applies a change. Each workspace
member is a potential recipient. A person's own direct edits are silent for them.
Writes through MCP count as external even for the credential's owner. A GitHub status
rule counts as GitHub's action. An automatic parent completion follows the actor who
finished the last open subtask.

Each account chooses which events count. Mentions and replies, new comments and status
changes start enabled. Task creation starts disabled. A project mute overrides every
choice, including mentions. Settings and mutes affect future events. A task in the
trash, under a trashed parent or in a trashed project generates nothing.

A new comment counts once per recipient. Its enabled reasons, in priority order, are
a mention of that person, a reply to their own human comment and a new comment. An edit
counts only for people newly mentioned. Replies to agents and mentions of agents have
their own webhook rules ([ADR 0015](0015-webhooks.md)). Creation counts once even though
the task has an initial status. Only an applied move counts as a status change.

## One row per reader and task

An atomic upsert folds events into `task_notifications`. A row is unread when
`read_at IS NULL OR last_event_at > read_at`. While unread it counts events, keeps the
union of their kinds and remembers any mention, even when a later change leads the
summary. It holds the latest actor, task key and title, plus the destination status or
comment ID when applicable. Comment text stays in the comment.

The first event after a read starts a fresh count and set of kinds. It leaves the read
time in place. The server stamps events at millisecond precision so a synced timestamp
can be sent back unchanged. It advances past both the previous event and the read time
even if the clock ties. Replaying an old read cannot hide the new event.

The `notifications` shape filters by the authenticated user. As with personal reminders,
a composite foreign key binds the reader to the task's workspace membership. Losing
membership removes the rows and project mutes. Purging a task or project removes its
rows. See [ADR 0004](0004-workspace-membership.md).

## Reading and retention

A device marks individual tasks through the event times it saw, or catches up a
workspace or one project through a cutoff. The latter marks each qualifying task
through its own latest event. A newer event leaves the task unread. The server caps
reads at its own clock and only advances them. Reading writes no history, MCP change
or webhook.

Comment read state ([ADR 0022](0022-comment-read-state.md)) stays independent by
default. A reader may choose to advance it in the same transaction as notification
reads, clearing the board's comment badge through that time. Reading comments never
acknowledges other activity on the task.

The server prunes rows read more than 30 days ago only while they remain read. It
checks at startup and hourly. Unread rows have no age limit. Whole-server backups
retain all three tables. An in-app restore waits for active pruning and prevents a
new pass until it finishes ([ADR 0011](0011-server-backups.md)).

## Web Push

Each account chooses a push mode, off by default. `mentions` rings only for an event whose
kinds for that reader include a mention or a reply; `all` rings for any event that made a
notification. Pushes follow every rule above, so a mute, a disabled kind, the trash or the
reader's own direct edit rings nothing. They reuse the reminders' Web Push subscriptions
and encryption ([ADR 0021](0021-reminders.md)), so they reach every browser where the
account turned notifications on, and none in the Android app.

No push service is called inside a write's transaction. `notifyTask` queues each push as a
`NOTIFY` payload, which Postgres delivers only on commit and drops on rollback, and the
server's listener sends it. Delivery is best effort: a failed send is logged, and a server
down at that moment misses the push, while the notification row stays. Every server
process listening would send a copy, which is acceptable because Throw runs one.

The listener gathers what arrives within a quarter second. It keeps one push per reader and
task, preferring a mention or reply. A burst over four tasks sends three and one more that
names the rest. A push carries the task's key and title, who did what, the comment for
comments and a per-reader, per-task tag, so a newer push for the task replaces the last
one. A tap opens the task in that reader's account, at the comment when there is one.

## Compatibility and scope

Protocol 1 advertises `notifications: true` ([ADR 0003](0003-api-compatibility.md)).
Older clients ignore the addition. Clients reaching older servers must hold the
shape and requests back, keeping pending reads for retry. There is no history backfill.

Raw GitHub link, review and check updates, reactions, drag reorders, native Android push
and new MCP tools are outside v1. Personal time reminders (THR-47,
[ADR 0021](0021-reminders.md)) keep their separate schedule, settings and delivery.

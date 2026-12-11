# 0022. Comment read state across devices

Status: accepted.

## Context

A board card marks comments written since the task's comments were last on screen (THR-197).
That record lived only on the device (`lib/commentsSeen.ts`): reading a thread on the phone
left the laptop's card lit. The record has a `since`, the time the device first kept it, and
every comment before it counts as read, so a first visit does not light up the whole board.

## Decision

The server keeps one read time per user and task (`task_comment_reads`, THR-240), as
[ADR 0021](0021-reminders.md) keeps reminders: keyed by `(user_id, task_id)`, bound to the
workspace membership by a composite foreign key and to the task, both cascading, and synced in
a shape filtered by `user_id`. It is advertised under protocol 1 as `commentReads`.

`readAt` is the newest comment's server time the reader has had on screen, so device clocks
play no part. `POST /api/comment-reads` takes a batch and keeps the greater of the stored and
sent times, cut to the server's clock; a replay or a late write from another device never
rewinds it, and one that changes nothing answers `{ txid: null }`. It writes no history, change
feed or webhook.

Devices write it through the outbox, optimistically, beside their own record, and count a task
read up to the later of the two.

### The baseline stays on the device

The device's `since` is still where its reading begins. We considered a per-user baseline on
the server instead, which a new device would adopt, so comments left unread elsewhere before
it was set up would show there too. It needs a second table and shape, and a first-writer rule
when several devices upgrade at once with different starts; the gain is limited to a device's
first hours, and a task opened anywhere quiets it everywhere afterwards. Keeping `since` per
device means:

- an upgraded device shows exactly what it showed before;
- a brand-new device lights up nothing older than itself, as before;
- later reads on any device reach all of them.

So that reads made before the upgrade reach the other devices, each device sends the task
reads its record holds (at most 2000, the record's own limit) once per server and account, from
a board connected to a server with the capability. It records completion after the batch is
acknowledged, so a failed or interrupted upload can be retried.

## Consequences

- Against an older server the app holds the shape back, writes nothing and reads only the
  device's record, as before.
- A device first set up after a comment was written will not show it as new, even if no other
  device has read it.
- Server backups carry the table with the rest of the database; it holds no credentials.

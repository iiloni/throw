# 0021. Personal task reminders

Status: accepted.

## Ownership and compatibility

A workspace member can set one time reminder per task, including a subtask.
Two members can choose different times for the same task. The reminder belongs
to the account across its devices. Setting it or ringing it leaves the task,
its history and its outbound webhooks alone.

The primary key is `(user_id, task_id)`. The server copies the task's workspace
ID on save. A foreign key to that user's workspace membership removes the
reminder when the member leaves. Purging the task or deleting the account also
removes it. Electric can therefore filter the separate reminders shape by
`user_id`. Its explicit column list excludes the derived, indexed `fire_at`.

The compatibility endpoint advertises `reminders: true` under protocol 1.
Clients use the shape, reminder routes and push routes only when the server
advertises support. A client using an older server can continue its ordinary
work and retain queued reminder writes until the capability appears. See
[ADR 0003](0003-api-compatibility.md) and [ADR 0004](0004-workspace-membership.md).

## Time and replay

`starts_at` and `next_at` are wall times to the minute. A null `time_zone`
follows the user's last reported zone, with UTC as the fallback before the
first report. A named zone stays fixed while the user travels. Devices report
their zone on first use and when it changes. Only a change report can replace
a zone another device already supplied. Travel recalculates floating fire times.
A snooze always refers to an instant.

The recurrence engine in `packages/shared/src/reminders.ts` follows Catch
ADR 0018. Daily, weekly, monthly and yearly schedules take an interval and
can end by date or count. Weekly repeats can select weekdays. Monthly repeats
can select the first through fourth or last weekday, or use the start's day
number, clamped to the month's last day. A skipped wall time moves forward
by the clock change. A repeated wall time rings on its first showing.

A PUT saves the user's schedule and a DELETE removes it. Both return the
transaction ID on a change and a null ID for an unchanged reminder on an
accessible task. A replay preserves the next occurrence even after a ring.
A separate settings resource holds the user's zone, Morning, Afternoon and
Evening times, and preferred snooze length of 15, 30 (default) or 60 minutes.

## Delivery and recovery

The server checks for due instants on startup and every ten seconds. It locks
the reminder, task, parent and project while checking eligibility, skips missed
repeats, and commits the next wall time, next instant and last ring before sending.
Delivery is best effort. A crash, push service rejection, rate limit or timeout can
lose that ring. The next tick and a process restart both use the committed schedule.
A server that is stopped commits no more of them, and has up to 8 seconds to send the one it has.

An in-app backup restore closes admission to the scheduler, drops any push still
being claimed and waits for in-flight deliveries before replacing the database.
Restoring an older archive intentionally rewinds schedules. An occurrence already
delivered before the restore can ring again if the archive still has it pending.

A task in the trash, below a trashed parent, or in a trashed project keeps its
schedule untouched. Restoring it makes it eligible at the next check. A ring
overdue by up to 24 hours is delivered once. Older occurrences advance silently.
The same rule applies after server downtime.

Browsers opt in per account and endpoint. The server encrypts the task title
for the subscribing browser (RFC 8291) and signs a VAPID token (RFC 8292)
using Node crypto. It checks HTTPS push hosts from Google, Mozilla, Apple or
Microsoft both when accepting a subscription and when sending, and never
follows redirects. A 404 or 410 retires the stale subscription. The server provides account-scoped unsubscribe for one browser.
The web client calls it before ending a session; signed out offline, or when the
server does not answer within five seconds, it unsubscribes the browser itself so
nothing rings for an account that has left. Other accounts and devices keep their
subscriptions.

The VAPID pair is generated on first use. Whole-server backups retain the pair,
subscriptions, settings and reminders so restored servers can reach subscribed
browsers. A holder of the archive could send pushes to those browsers. Session
credentials follow the existing [backup policy](../backups.md).

## Client slices

The server supplies up to sixteen upcoming wall times per active reminder from
`GET /api/reminders/alarms`, including its fixed zone (or null) and snooze
instant. Android schedules the soonest instant for each reminder with AlarmManager.
Floating wall times follow the phone's zone, including when travelling offline.
Android rebuilds alarms after boot, app updates and clock or zone changes. It keeps
the last rung instant and wall time for a day to suppress repeats from stale snapshots.
On devices without exact-alarm access, Android may deliver an alarm late.

Settings → Notifications enables local alarms on the phone. A persisted hourly network
job refreshes the list while the app is closed. Android may defer the job to save battery.
The job waits while the device has unsent edits and discards replies superseded by local changes.
A notification tap opens its task. Done dismisses that occurrence. Snooze rings again
locally after the account's chosen delay. The phone retains the deadline until the
foreground app writes it through the outbox, or the hourly job sends it to
`PUT /api/reminders/:taskId/snooze` before fetching the schedule. The latter updates
only an existing personal reminder, and only to a later deadline than a snooze it already
holds. Older servers can receive the snooze through the foreground outbox. A deadline that
passes before either sends it has already rung on the phone, so it is dropped unsent.
A cleared or trashed reminder stays cleared: the next foreground sync also withdraws its
notification, so a stale Snooze cannot ring it again. While the app is open, a
notification's Snooze reaches the outbox at once.

The native service rings for the active account. Switching accounts cancels its alarms
and posted notifications and removes its native bearer token. Unsent snoozes stay scoped
to the departing account until it returns. Signing out also erases its pending snoozes.
The server's own 401 ends background refresh for that session (ADR 0003). Android's Automatic clock setting
follows the system's 12- or 24-hour clock.

The web slice syncs `reminders` into a persisted collection and writes set, snooze
and clear through the outbox, so they work offline; the device computes `nextAt`
with the shared helpers to show a reminder at once. It resolves floating reminders in the
zone the server keeps for the user (from the zone report and settings, kept for offline), not
its own, so they show when they will ring. Saving a changed schedule clears `lastFiredAt` on
the server and the device alike: a new schedule has not rung, so it offers no Snooze. More in the task's dock opens
Catch's reminder panel (a drawer page on a phone, ADR 0009), a chip under the title
snoozes, changes or clears it, and board cards carry a quiet bell. Settings →
Notifications turns push on per browser and sets the snooze length and quick times,
which sync through `/api/reminders/settings`; a device's unsent choice wins over the
server's until it is sent. The device reports its zone on first use and again only
when it changes. Settings → General picks a 12 or 24 hour clock for this device.
The service worker shows a push as a notification tagged by task; a click focuses
a window of the account and opens the task there, switching account when it rang
for another one signed in on the device, or opens the app on the task when no
window is open. Web Push delivery requires
outbound access to the browser's service and a secure browser context.

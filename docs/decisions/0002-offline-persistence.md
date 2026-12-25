# 0002: Offline persistence and the outbox

Status: accepted (2026-10-13)

## Context

The app has to show and change its data without a connection, on the web and
Android. Catch solved this; Throw takes the same approach.

## Decisions

**Each user's synced data is kept in SQLite on the device.** Collections persist to a
database per user (`lib/localStore.ts`): SQLite compiled to WebAssembly on OPFS in the
browser, and the Capacitor SQLite plugin on Android. Electric identifies a shape by its URL
alone and every user syncs the same URLs, so users never share a database. Without a
database (private browsing, an old browser) the app still works online, in memory.

**Writes go through an outbox.** `write()` applies a change to the collections at once and
stores it in IndexedDB before sending it. The outbox sends writes in order and retries
until the server has them. A write is dropped only when it can never succeed (the server
refused it, or the row was deleted elsewhere), and the user is told. Losing a connection,
a session or protocol compatibility pauses the outbox; it never discards it. A task change
the server does not apply because of a conflict is not a dropped write: the write succeeds
and the refusal is recorded in the task's log (ADR 0005).

**A refused value goes with its write.** Each queued update holds the whole row its page had, so the
ones made after a refused change hold the refused values too. They are corrected as it leaves the
outbox, in one IndexedDB transaction, and keep every field that they changed themselves
(`dropRefused` in `lib/rebaseWrite.ts`). The same goes for the fields of a task that the server did
not apply.

**Writes are safe to replay.** A write can reach the server and lose its response, so the
outbox may send it again. Creates and deletes that were already applied answer
`{ txid: null }`.

**The optimistic copy hands over on the transaction id.** A write route returns the id of
its Postgres transaction, and the client keeps the optimistic row until Electric streams
that transaction back.

**One tab keeps the outbox.** Tabs elect a leader with Web Locks (`lib/outboxLeader.ts`), and
the others wait in line for it. When that tab closes, the next takes the outbox over and sends
what was left in it before anything new. It waits 10 seconds first, so that a tab that only
reloads has its outbox back: offline, a tab without one cannot save. Changes left by a tab that
did close wait that much longer, unless another tab has something to write first. That tab then
takes the outbox over at once and queues its write after them: sent straight away, it would reach
the server before them, and the older one would win. It was made before the tab had read the
older ones, so it is also changed to replace what they leave, or the server would refuse a task
edit as out of date (ADR 0005, `lib/rebaseWrite.ts`). It takes over the fields that they changed
and it did not, since it shows, and for a reminder is sent, as the whole row its page had. A new
reminder schedule stays as it was set, and a position is dropped when an older write moved the task
out of the column it was for. A row that they deleted stays off the screen. While some tab has the outbox, the others
send their writes straight away and need a connection. A write leaves the outbox once the server has it, not once
it streams back, so a tab that takes over does not send it again over something newer.

**Signing in or out is a full page load.** Collections open the user's database when their
module loads, so a page never holds two users' data. Signing out deletes the device's copy
and its outbox, after a warning when changes are still unsent.
After session expiry, the sync indicator offers sign-in again. It refuses while a draft
outside the outbox is open, waits for pending writes to reach durable storage, and keeps the
device's copy so the same account resumes syncing where it was. If another account signs in
instead, it starts at `/`, and the first account's copy stays on the device until that
account signs in and out again, as in Catch.
Several accounts can be signed in at once (ADR 0016): signing out removes one account and
its data, and the device carries on as another.

**A collection has a `schemaVersion`.** Changing the columns a shape syncs bumps it, and
devices drop and resync that collection.

## Consequences

- Offline, a collection never becomes "ready", because that needs the server. Pages decide
  what to show with `useAwaitingSync`.
- The outbox's format is device data. Changing what a queued write looks like needs a
  migration that keeps queued writes.
- The dev server has no service worker, so offline tests block `/api` instead.

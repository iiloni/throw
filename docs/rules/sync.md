---
paths:
  - "apps/web/src/lib/**"
  - "apps/web/src/routes/**"
  - "apps/server/src/db/**"
  - "apps/server/src/lib/**"
  - "apps/server/src/routes/**"
  - "apps/server/drizzle/**"
  - "packages/shared/src/**"
---

# Sync, the outbox and the device's database

## How data flows

1. Clients read through **TanStack DB collections** (`apps/web/src/lib/collections.ts`), which
   Electric keeps in sync with Postgres. Each user's collections are kept in SQLite on the
   device (`lib/localStore.ts`, ADR 0002), so the app shows its data offline.
2. Clients never talk to Electric directly. `GET /api/shapes/*` is an auth proxy that pins
   each shape to rows in the signed-in user's workspaces and an explicit column list.
3. Rows belong to a workspace, and a user reaches them through the `workspace_members` filter
   (ADR 0004). Personal reminders, comment reads and notifications also belong to one user
   (ADRs 0021–0023). The first version has one member per workspace.
4. Writes are optimistic and queued: `write()` applies them to the collection immediately and
   stores them in an outbox, which sends them to the REST API in order, retrying until the
   server has them. The API returns the Postgres `txid` so the optimistic state is dropped
   once Electric streams that transaction back, or `{ txid: null }` for a replayed write it
   already applied, with an `appliedTxid` that names the transaction which made the change. A write
   the server has leaves the outbox at once, and is kept beside it and shown, but never sent again,
   until its rows are saved on the device (`lib/takenWrites.ts`).
   Every transaction on the outbox's IndexedDB, a read too, is committed as it is made (`commitNow` in
   `lib/localStore.ts`), or a reload just after a change could lose it (ADR 0002), in another tab too.
   So none may write what depends on its own read. Tabs share the record of a taken write: once it is
   stored, change it only through `revise`, which reads and writes apart, under a Web Lock. While it waits
   for room on the device, `FinishedWrites` has it, and `revise` changes it there.
   Take a change that is done out of the outbox, or a part of one, only through `finished`
   (`lib/finishedWrites.ts`), and store a corrected one with its `noteChanged` or `store`. On a device whose
   storage fails, a newer one that left first would be undone by an older one (ADR 0002). What reads the
   outbox to count what is unsent leaves out `finishedWrites`.
   "Blocked" is a refusal by something in front of a server that is there. A discard of such a change
   (`discardBlockedWrite`) takes along what the server would refuse without it, by `lib/discardPlan.ts`
   and the table in ADR 0002.
5. IDs are UUIDv7 and are generated **on the client** so rows can be created offline.
6. Components call actions in `apps/web/src/lib` (such as `lib/projects.ts`) rather than
   mutating a collection directly. Those actions wrap their changes in `write()`; collections
   have no mutation handlers, so a change outside `write()` throws.
7. While an account signs out, no change or file of it is saved or sent (ADR 0016). `sendUnlessHeld`
   (`lib/collections.ts`) keeps every change of the outbox, so whatever wakes that needs no check of its own.
   Keep a change waiting there: an error would count as a failed try. `compatibleFetch` refuses any
   request but a `GET` meanwhile. What a sign-out itself asks of the server, and a `POST` that only reads, goes
   through `unheldFetch`. What a page saves outside the outbox has a sign-out wait with `noteSaving`.
   While the changes are only counted (`isHeld`, but not `isLeaving`) nobody has agreed to lose them, so
   delete nothing then. A sign-in goes ahead of a stuck sign-out after 20 seconds, so ask `stillMarked` before
   each step that deletes something of an account. Every place that signs out passes the number its user
   agreed to lose to `signOutAccount` or `signOutCurrentAccount`, and asks again if that returns another.

## Adding a synced table

Add it to the Drizzle schema with a `workspaceId` (or a parent that has one), generate a
migration, add a Zod schema to `packages/shared`, add a shape in `routes/shapes.ts` with a
membership filter and a column allowlist, add write routes that check membership, return
`{ txid }` and are safe to replay (naming an `appliedTxid`, see `server.md`), then add a persisted
collection. If clients write to it, add it to `writableCollections` and `send()` in `collections.ts`.
A request that sets other fields than the mutation's `changes` needs a case in `sentFields`, and a
change made by another one's request a case in `carriedBy`. A refusal by the server that depends on other
rows needs a case in `refusedOf` (`lib/discardPlan.ts`), and a row in the table of ADR 0002.

## Shapes

- Electric rows skip the collection's Zod schema, so column types that need parsing (such as
  `timestamptz` into `Date`) go in a `parser` option on the collection's `shapeOptions`.
- A shape's `where` uses a subquery on `workspace_members`. Electric moves rows in and out of
  a shape when membership changes, so do not denormalize a user id onto rows to filter them.
- After an Electric upgrade or a change to a shape's `where`, run `e2e/taken-changes.spec.ts`: taken
  writes rely on Electric streaming every `UPDATE` in a shape with a subquery (ADR 0002).
- "Syncing…" goes by what each stream asks (`lib/catchUp.ts`, `docs/code/shell.md`), so a shape's
  requests must go through `shapeFetch`. A change to how a stream comes back after a pause or a lost
  connection changes what it shows.
- The shape proxy answers `no-store`. Electric's responses are cacheable, and a browser that
  kept them would restart a reload from an old snapshot that counts as caught up.
- After a failure a stream waits 10 seconds at most, and tries again once another gets through, the
  server answers the compatibility check again or the device has a connection (`lib/shapeRetry.ts`).
  An answer with a `Retry-After` is left to Electric's client, which nothing hurries. A stream that
  keeps syncing must not call `tryAgainSoon`, or it would hurry one that keeps failing.
- While a proxy refuses a table with a 401 (`refusedTables` in `lib/compatibility.ts`, ADR 0003), its
  requests go out without `live` (`lib/shapeAtOnce.ts`), so that an answer ends "Offline". Do not end it
  by how long a request is held: only "Syncing…" goes by that (`SILENCE_MS`), as it sends nothing itself.
- After any other failure the first request goes out without `live` too (`canTellOfReturn`), or the server
  would hold the one that tells the outbox of its return. Each table does so once in 30 seconds, or until
  `noteFirstTry`, as one whose `live` requests alone fail would be asked without end. Never take a request
  that is held for a return.
- `onServerBack` (`lib/compatibility.ts`) ends the outbox's wait. Call it only for a return: the check
  works after it had not, or a table that had itself failed gets through, and for each of the two every
  30 seconds at most while nothing gets through. Anything more would have a change that cannot get
  through sent in a loop. `noteFirstTry` ends the 30 seconds: call it only as the outbox gets to another
  change. A return must not lead to `tryAgainSoon` or to `offline: false`: listen with
  `onConnection` (`lib/localStore.ts`) for those. `e2e/sync-return.spec.ts` checks it.
- The outbox's library hears of a return only between tries. `tryOnceMore` (`lib/collections.ts`) covers one
  during a try. It has to listen before the library does, or it would repeat the try that a return starts.
- Only a request of which a late copy changes nothing may be given up while it waits for an answer
  (`lib/unanswered.ts`, the table in ADR 0002). Before you pass `signalFor` to one more, show that in
  `routes/replays.integration.test.ts`. One that has it has to stay so: a new task field goes by the
  change id, and what a client makes again after a deletion gets a new id.
- Electric's client ends a stream for good over a 4xx other than 409 and 429, and over an answer that is
  cut off or not Electric's. `compatibleShapeFetch` throws instead, so that the stream tries again. The
  shape proxy answers 502 when Electric refuses the server itself: a device would take a 401 for the end
  of its session.
- Postgres 16 and later can leave Electric waiting up to 20 seconds for a commit on a quiet
  server, until the release after 17.12 and 18.7. `db/walNudge.ts` checks 250 ms after a
  transaction whether Postgres is behind, and wakes it with an empty commit if so. A role that may
  not see that goes by whether anything was written. The look for due reminders is a transaction too, at
  every start and each 10 seconds, which covers a stop that came before that check. Write synced
  tables in `db.transaction`, as `currentTxid` already requires; a bare `db.update` is not covered.
- Electric deadlocks with a write if it has to set `REPLICA IDENTITY FULL` when a table's first shape
  opens, so `db/replicaIdentity.ts` sets it with the migrations, before every server start. It reads
  the tables from `SHAPES`, those in a `where`'s subquery included, so a new shape needs no entry
  elsewhere. A dev server that only reloaded has not run it: use `./scripts/dev.sh migrate`.
- Raw shape messages (what `shapeRows` in `e2e/helpers.ts` returns) hold every value as a
  string: booleans are `true` in a snapshot but `t` in later changes, and `jsonb` is a JSON
  string. The client's parser handles both.
- `jsonb` does not keep key order, so a synced value differs from the one the device wrote as a
  string. Compare or key by `canonicalJson` (`lib/canonicalJson.ts`), not `JSON.stringify`.

## Collections

- TanStack DB is pre-1.0. Keep its usage inside `src/lib/collections.ts`, `src/lib/localStore.ts`,
  `src/lib/outboxLeader.ts` (which wraps private parts of the outbox library), `src/lib/shapeLog.ts` and
  `src/lib/takenWrites.ts` (which wrap a collection's sync and draw over its synced rows) and route files
  so upgrades stay contained.
- Every tab streams and saves rows by itself. `saveInOrder` (`localStore.ts`) keeps the saved rows
  those of the offset saved with them, which the taken writes rely on (ADR 0002). It needs every
  collection to sync eagerly and to fetch through `shapeLogs.fetchFor`, which `shapeOptions` in
  `collections.ts` does.
- A page goes on from the device's rows and asks only for what has changed since. Electric's collection
  would take a snapshot of every shape with a subquery on each start, as it does not save which filter
  values let a row in (its "tags"), so `Stream.watch` (`lib/shapeLog.ts`) tells it that none are needed.
  Only rows that move out need them, as when a workspace is left: `fetchFor` looks for that and has the
  collection take a snapshot. So does an update to a row that the device does not have, and a client that
  goes back to the log's start without a 409, which its collection is not told. `fetchFor` knows that by
  the `cache-buster` that `@electric-sql/client` adds to a request from the start (`offset=-1`) only once
  it has told its collection of a 409. An upgrade of that or `@tanstack/electric-db-collection` must pass
  the tests for it in `lib/shapeLog.test.ts` and `e2e/start-from-saved.spec.ts`.
- Electric names rows that move out once, so an answer that does must never reach a collection without
  their tags. `fetchFor` refuses it also when its request was called off, as when the tab is hidden:
  Electric can still use such an answer, and asks for it again if it is refused. A build that could miss
  one saves its place without `movesHeard`, and the next start then takes a snapshot, once. If a fault
  like that ever ships, rename the mark.
- Tabs take turns with the database's files, a burst of statements at a time (ADR 0002). An upgrade of
  `@tanstack/browser-db-sqlite-persistence` must keep what `patches/` changes in its worker:
  `e2e/shared-database.spec.ts` checks it. Run that in Firefox too.
- A hook that returns a live query's rows passes them through `useSteadyRows` or `useSameRows`
  (`lib/steadyRows.ts`). The query makes a new array whenever its collection changes state, though no row
  has, and a board would draw all its cards again for each.
- Bump a collection's `schemaVersion` in `collections.ts` whenever the columns its shape syncs
  change, or devices keep reading rows of the old shape from their local database.
- A collection syncs only while something reads it, unless it sets `startSync: true` and
  `gcTime: 0` as statuses and tasks do. A write to one that is not syncing waits the full
  hand-over time for a transaction it never streams.
- A cold start is phased (`lib/startupPhases.ts`, THR-214): the critical collections a board
  paints from (`CRITICAL_COLLECTIONS`, workspaces and projects first) read the device's SQLite
  first, while `shapeFetch` holds every Electric request and the other collections, which
  `collections.ts` starts afterwards (`syncedLater`), hold their SQLite calls. A new collection
  a board's first paint needs joins `CRITICAL_COLLECTIONS`. `useLocalRowsReady` counts a
  collection only once its stored rows are committed, not at the metadata commit before them.
- Collections open the signed-in user's local database when the module loads (top-level
  await), so signing in does a full page load. Offline, collections never become ready (that
  needs the server); pages wait with `useAwaitingSync`, not `isLoading`.

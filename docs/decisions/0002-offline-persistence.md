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

**Saved rows are those of the offset saved with them.** Every tab streams and saves by itself, and
the persistence package numbers saves per tab. Two tabs could number a save alike, and the second
was dropped, or a slow tab could put older rows back after a newer save; the offset saved next then
claimed rows the device did not have, and Electric never sent them again. `saveInOrder` in
`lib/localStore.ts` runs a collection's saves one at a time across tabs (a Web Lock), numbers them
itself, and takes only a save whose offset is past the saved one in the same log. A save that fails,
or that does not follow the saved rows, is not made, and that tab saves no more of the collection
until it starts again, takes a new snapshot or finds that another tab saved as much: its screen
stays right, and the next start streams the rest from the older offset. This relies on collections
syncing eagerly, since every full snapshot then truncates. Tabs do not relay rows to each other,
because a relayed row could be older than the one shown.

**A tab keeps the database for a burst of statements.** One tab at a time has its files open, and the
package's file layer gave them up after the running statement when another tab asked. Tabs that opened
together then swapped after nearly every statement. That is slow in every browser, and in Firefox
155 and 159 (no longer in 162) each swap costs about 80 ms, since they record a call stack through
SQLite's WebAssembly code: three tabs often needed 11 to 20 seconds for what one does in 3, and gave up on the
device's rows. Our patch to `@tanstack/browser-db-sqlite-persistence` keeps them until the tab has asked nothing
for 20 ms, or has had them for 100 ms and no transaction is running. A longer limit does little more
for the total, and makes a change in another tab wait longer.

Electric's collection holds back what streams until the device's rows are loaded, and then stamps
all of it with the last offset it read. `ShapeLogs.fetchFor` (`lib/shapeLog.ts`) therefore asks for
nothing more, once a stream has caught up, until those rows are there.

**A start asks only for what has changed.** Electric gives each row of a shape with a subquery "tags",
which say what let it in, and names those when rows move out, as when the user leaves a workspace. Its
collection does not save them. So on every start it took a new snapshot of all but the three tables
filtered by `user_id`: the whole workspace was downloaded, saved and drawn again before the newest change
showed. A page now goes on from the saved offset without them (`Stream` in `lib/shapeLog.ts`). It takes a
snapshot when the log says that rows have moved out, or changes a row that the device does not have. The
saved state keeps saying that the rows had tags, so an older build still takes its snapshot.

The log says only once that rows have moved out, and a device that goes on from after that would keep them
for good. So the page refuses such an answer even when its request was called off, as happens when a tab is
hidden, and is given it again. It also takes a snapshot when Electric's client goes back to the log's start by
itself, which its collection is not told. The client does tell it when the server no longer has the log
(409), and marks its next request (`cache-buster`), by which the page tells the two apart. The 409 alone
does not say so: the client also asks ahead, and can go back to the start without having used that answer.
The first builds that went on from saved rows could miss the event.
The saved place now says that its build cannot (`movesHeard`), and a start from one that does not say so
takes one more snapshot.

If the device's rows cannot be read, or the database has answered nothing for ten seconds while the
server would give its rows, the collection starts over without the device: that page takes all rows from
the server and saves none, and the next page tries the device again. Offline, behind a proxy that refuses
the tables, or while sync waits for an update or a sign-in, it waits on, since the device's rows are all
there is. The compatibility check does not tell of such a proxy, and a page that starts has asked for no
table yet, so it asks for that collection's own (`serverGivesRows` in `lib/compatibility.ts`).

On Android the database's native connections outlive the page, and so does a transaction that a page
left half done as it closed. The next page rolls those back before it opens anything
(`nativeConnections`), or the database would stay locked until the app's process ends.

**Writes go through an outbox.** `write()` applies a change to the collections at once and
stores it in IndexedDB before sending it. The outbox sends writes in order and retries
until the server has them. A write is dropped only when it can never succeed (the server
refused it, or the row was deleted elsewhere), and the user is told. Losing a connection,
a session or protocol compatibility pauses the outbox; it never discards it. Neither does an answer
that is not the server's own, such as a proxy's (ADR 0003, and below). A task change
the server does not apply because of a conflict is not a dropped write: the write succeeds
and the refusal is recorded in the task's log (ADR 0005).

**A change is on the device as soon as it is on the screen.** `write()` asks IndexedDB to store the
change in the same browser task in which the page shows it. Left to itself, the browser commits it only
once the page has heard that this worked, after every earlier transaction on the outbox, and undoes it
if the page goes away first. A page that is busy drawing hears late, so a reload, a closed tab or the
end of the app just after a change could lose it. Every transaction on the outbox is therefore
committed as it is made (`commitNow` in `lib/localStore.ts`). So are the reads, since changes wait
behind them, also those of another tab. So none may write what depends on its own read: it would stay
open until its page has heard the answer. What needs that (`revise`, below) uses two transactions and a
Web Lock. "1 unsaved" means that the server does not have the change yet, not that the device doesn't.
There are two exceptions (below): a tab without the outbox stores nothing, and one that is just taking
it over stores a change only once it has read what was left there.

**The outbox tries again once the server is back.** After each failed try it waits twice as long, up to
78 seconds, and keeps that count over a reload. The connection returning or the app coming back ends
the wait. So does the server, which can be away while the device keeps its connection (`onServerBack`
in `lib/compatibility.ts`). It is back when it answers the compatibility check after it had not, or when
a table that had failed gets through, as after its database was away and the check still worked. The
tables wait up to 10 seconds between tries, at random, so devices do not all return at once. A server
that is still away gets no extra request from the outbox.

- A table that is up to date asks with `live`, which the server holds for some 20 seconds while nothing
  changes. Tried again like that, it would tell of the return only then. So the first request after a failure
  leaves out `live` (`canTellOfReturn`), until one gets through, and the next is held as usual. For 30
  seconds after that, or until the outbox goes on to another change, a new failure of that table does not lead
  to another such request: if only its `live` ones failed, it would be asked without end. A request that is
  held does not count as a return: a server without its database can take many seconds to say so.
- The outbox is not woken by each table. One that synced all along does not wake it, or a blocked change
  (below) would be sent over and over while another table keeps failing. While a change is blocked only
  the check wakes it, since tables can also fail now and then. For a change that the server itself fails
  on, tables wake it every 30 seconds at most.
- Nor does the check wake it more often than that, for a server that comes and goes. A return too soon
  after the last, of the check or of a table, counts once the 30 seconds are over. Not if the server is away
  again by then, or for a table's return if any table has failed since: then the next return tells. One whose
  request is only held has not failed. The check's counts sooner
  once a table that had failed gets through. That is fresh news of the server, and tables have a limit of
  their own, so returns wake the outbox twice in 30 seconds at most. It then counts for the check too,
  which tells no more of its own. Only a return while
  changes waited starts either limit, and the first try of the next change ends both (`noteFirstTry`),
  with a return that waits to count. Otherwise an earlier return could delay what is sent after the next
  outage. The end of the change before it would be too soon: the server can come and go while that
  streams back. A change that is kept for a sign-out has not been tried yet.
- That does not make the other tables try again, for the same reason. The check does so itself, once.
- It does not say that the device is online: a change or a table that gets through does.
- Only the tab with the outbox sends, in order. What a try has sent as the server comes back may have
  left before that, so if the try fails there is one more of the same change at once. That includes an
  answer that breaks off after its headers, and a failure that the device could not store. A change that
  left after the return gets no second try, also when that return counts only later. Nor does one whose
  own check found the server back, which has not left yet.
- The same goes for the connection or the app coming back during a try, which includes the questions before
  the request and after a refusal whether the server is there. The outbox itself hears of those only between
  tries, and the change would wait up to 78 seconds. However often they come back during one try, there is
  one more, and none if the request left after the return. A table or
  the server alone does not count here, or a blocked change would be sent over and over.
- A device that is full, or whose storage fails, may be unable to store that a try failed. The change is
  tried again all the same, after the same wait (`keepTrying` in `lib/outboxLeader.ts`). The outbox library
  would set no time for it, and all that waits behind it would wait too. Nor does the outbox stop when a
  change that is done cannot be removed (below). An outbox that is gone, as after a sign-out in another
  tab, does stop, and nothing is stored in it again.

**A change that gets no answer is given up and sent again, if a late copy of it does no harm.** A server
or a network that vanishes without closing the connection leaves a request open for as long as the browser
waits, and every change behind it waits too. The outbox gives such a request up (`lib/unanswered.ts`), but
the first copy may still reach the server after the second try and a newer change. So this is only for
the kinds of which a late copy changes nothing. `replays.integration.test.ts` checks both columns against
Postgres.

| Given up and sent again | Waited for: a late copy undoes a newer change |
| --- | --- |
| Every edit of a task, its moves, tags, parent, trashing and restoring included: the server knows it by its change id | Anything new, a relation included: it would be back after it was deleted |
| Deleting a comment, reaction, relation, tag or workspace: what is made later has another id | An edit of a comment, tag, status, project, workspace or file: it carries no id, so the last to arrive stands |
| Comments and notifications that were read: the time only moves forward | Setting and removing a reminder, which goes by its task |
| | Deleting a task or project for good, and removing a file: it may have been restored in the meantime |
| | Deleting a status: the first copy can be refused while the status is in use, and a late one not |

- It takes a time limit and an answer. 40 seconds are enough if the server has been away since the request
  left, or a table failed and got through again, and otherwise it takes two minutes. Then the server has
  to give a table's rows, and five seconds later the request is given up. A server that is away therefore
  gets nothing extra, but for one try if it went in those five seconds.
- Neither would do alone. A return shows nothing about an outage that nobody noticed, and would cut off a
  long description that is still being sent. A limit alone would send to a server that is away.
- Two minutes is past the one after which most proxies answer for a slow server themselves. A server that
  gives rows but takes longer than that for a change gets the change again.
- On top of that comes the time to send it at 8 KB a second: some two minutes for each megabyte. The
  limit doubles each time the same request is given up, up to eight times as long, so one that is only slow
  gets through. That is past the five minutes after which the server ends a request still arriving.
- The check alone does not count as an answer, since it works while the database is away. A hidden tab asks
  for no tables, so it gives up only once it is seen again. Tables that are cut off in the same way as the
  change get no answer either, until the browser ends their requests.
- The next try follows at once (`tryOnceMore`). It says neither that the device is offline nor that the
  change was refused. A tab without the outbox waits on, as it would have to undo the change.
- Nothing is given up while the account signs out, since the first copy may still get through and a second
  one would be kept. A change that the user discards meanwhile is waited for too: its next try would drop
  it, and the first copy could then bring it back.

**Finished changes leave the outbox in the order they were done**, also on a device that is full or whose
storage fails for a while. One that stays there is sent again by the next page, which cannot tell that it
is done. Had a newer one left before it, the older would undo that on the server: an old name comes back, or
a deleted tag. While both are there they are sent in order, and the newer one stands. So whatever takes a
change out, or a part of one, goes through one place (`FinishedWrites` in `lib/finishedWrites.ts`).

- All that is done goes in one IndexedDB transaction, with what is to be stored along with it: corrected
  changes, how a try went, and records of what the server has taken (all below). If that fails, a second
  transaction only removes, since a full device can have room for that. Then those records are not kept, and
  the rows show the changes once they stream. If that fails too, all of it stays as it was.
- What the device could not do is tried again with each later change, and after 1 second, 2, 4 and so on up
  to a minute. It sends nothing. It waits while the account signs out or its changes are counted.
- A record that waits for room moves along with the log meanwhile, and is dropped once its rows are saved
  (`revise`). With the place it had at first, a page that opens offline would take the saved rows for newer
  than the change, and show the text from before it. Left behind, it could bring back a deleted row once the
  log starts again.
- A change that is done and still there is not unsent. The page says so with a Web Lock for each
  (`finishedWrites`), so that no tab counts it, also when signing out, and no file waits for it. The browser
  lets go of the locks with the page, and the next page then counts what it sends again.
- A change of which the server has a part stays whole on the device while an older one is still there.
  Without that part it would no longer undo the older one.

What remains if the storage fails until the page closes: the next page sends its finished changes again, in
order. That can put them over a newer change of another device, or bring back a new row that one has
deleted. In a browser without Web Locks other tabs still count them.

**Nothing is sent while the account signs out.** Signing out deletes what waits, as its user agreed.
Many things wake the outbox: its own next try, the connection or the server returning, the tab that had
it closing, the change before getting through. So one place keeps the changes, whatever woke it:
`sendUnlessHeld` (`lib/collections.ts`), before each request, and once more after the compatibility check,
which can take ten seconds. A change that is kept waits there. It has not failed, so it stays on the
screen, in its place in the queue, and with as many failures as it had. It goes at once if the account
stays. If the sign-out did delete the outbox, what an open page still has of it is never sent, also when
the account signs in again; what the page changes from then on is. A request that has already left cannot
be called back. ADR 0016 has how tabs know of a sign-out, and how it counts what waits.

**A change that something in front of the server refuses is kept.** A proxy, firewall or tunnel can
answer 403, 404 or 413 to a request the server never saw: while the server restarts, or for good, when
a rule dislikes the text. The change stays first in the outbox and is tried again, up to a minute
apart. Right after such an answer the device asks whether the server is there (`isServerThere`), and is
offline if not: a hotel's sign-in page and a proxy whose server restarts answer that as well. The
change is not skipped, since the ones after it may build on it. So the sync indicator says
“Blocked”, and its details name the change and let the user discard it, as below. Without that, one change that can never get through
would hold up the outbox until the user signs out, which deletes all of it. A proxy's 401 is not
“Blocked” but offline, since it asks for a sign-in rather than refuse the change (ADR 0003). A tab without the outbox
cannot keep the change: it undoes it and says why.

**Discarding a blocked change takes along what cannot be without it, and nothing else.** The changes
after it were made on top of it. The server would refuse some of them, each with a message of its own
that blames another device. So the device plays them twice over what the server has, once with the
discarded change and once without it (`planDiscard` in `lib/discardPlan.ts`). One that the server would
refuse only without it goes. All others stay, also those that it would refuse either way, or that are
about rows this device does not know. The question before a discard counts what goes, so nothing goes
that the user has not agreed to. Read marks go uncounted.

| Discarded | Goes with it | Stays |
| --- | --- | --- |
| A new workspace, project, status, tag, task or comment | Every edit and deletion of it | |
| A new workspace | Its projects, and what goes with those | |
| A new project | Its statuses, tags and tasks, and what goes with those | |
| A new status | | A new task in it gets the default backlog status, as the server would give it. A task that was moved there keeps the status it had |
| A new tag | Its subtags, and its place on tasks | A new task, without the tag. A task that was given it as its primary tag keeps the one it had. A tag that was moved under it stays where it was, with its color and icon |
| A new task | Its subtasks, comments, reactions, relations, tags, reminder and read mark, and its files that wait to be uploaded | A task that was made its subtask, where it was |
| A new comment | Its reactions, and its files that wait | A reply, as a comment of its own |
| A new relation, tag on a task or reaction | Its removal | |
| A new reminder | Its snooze and removal | One that is set again after it |
| Moving tasks out of a status, or another default status | The deletion of that status | |
| Moving a task or tag out of another | The deletion of that other one for good, which would now take it along | Moving the other to the trash |
| Moving a task or project to the trash | Its deletion for good | |
| Making a task a task of its own | Subtasks added to it | |
| A color, project key or relation that was given up | A relation the other way round | A tag that took the color, without it. A project that took the key, with the key it had |
| Taking the color or icon off a tag | Moving it under another tag, which cannot have those | |
| A move to another column | Its place in that column | |
| Any other edit or deletion | | All of them. An edit replaces what the server has. A text is saved whole, so a later edit of it may hold words of the discarded one |

An edit of a field that the discarded change had set names the value from before that one. So the server
still notices when another device has changed the field meanwhile (ADR 0005).

An edit that has several fields loses only those the server would refuse, and goes if none is left. The
question says how many changes stay with less than they had.

All of it is one IndexedDB transaction. Until then:

- A try may be under way. The discard waits for it, since the change may get through. Then it stays, with
  all that needs it, and a notice says so.
- It is stored with the change that it is discarded, so a page that closes meanwhile leaves the discard to
  the next one. The change is not sent again. A device without room for that takes the change out right away
  instead. If the page closes at that moment, what needs the change is still sent, and refused. One that can
  do neither keeps the change blocked and says that it could not be discarded.
- It does not depend on what the last try met. Offline it is made at once.
- It waits while a sign-out counts the changes, like any other.

An earlier try may have arrived, with only its answer lost, or still arrive after it was given up. If the change has streamed since, what needs it
stays. If not, that goes, and the change itself shows again as it streams.

**A refused value goes with its write.** Each queued update holds the whole row its page had, so the
ones made after a refused change hold the refused values too. They are corrected as it leaves the
outbox, in one IndexedDB transaction if the device can, and keep every field that they changed themselves
(`dropRefused` in `lib/rebaseWrite.ts`). The same goes for the fields of a task that the server did
not apply.

**Writes are safe to replay.** A write can reach the server and lose its response, so the
outbox may send it again. Creates and deletes that were already applied answer
`{ txid: null }`, with the `appliedTxid` below where a row can tell it.

**The optimistic copy hands over on the transaction id.** A write route returns the id of
its Postgres transaction, and the client keeps the optimistic row until Electric streams
that transaction back.

**A write the server has taken leaves the outbox, and shows until its rows are saved.** Kept in the
outbox until it streamed back, it was sent again by the next start over anything newer. Dropped
instead, a page that opened offline showed the rows from before it, and the next edit of a text that
is saved whole, such as a comment, put the older text over the newer. So `pushWrites` moves it, in
one IndexedDB transaction, from its `tx:` key to a record of its own under `taken:` in the same
store (`lib/takenWrites.ts`, kept as in Catch where it can be, with a few parts that only Catch
uses). Pages show it over the
synced rows and under every write that is still queued, and never send it.

A write can take several requests, such as emptying the trash. One that fails after the server has
taken some of its changes is split: those are kept as taken, and only the rest is tried again, or
undone if the server refuses it. One for which the server names no transaction, neither a new one nor
the one of an earlier try, stays in the write until the rest is through. Nothing else would show it.

It must not cover anything newer than itself. Electric's log is in the order of commits, so all that
the device had read of it before it sent the write is older. The record holds that place
(`sentAt`), the further of what this tab had streamed and what any tab had saved, which moves along
with the stream until the write's own transaction arrives. A page shows a write that an earlier one
left only when its saved rows are in the same log and no further along than that. Shown are the
fields the request set, not the whole row, and of a task not the ones the server refused. The next
edit of a task therefore replaces what the server has, and its check (ADR 0005) stays as it was.

Tabs that follow the same write share its record, and each reads the log at its own speed. So a tab
that has read on compares its place with the one that is kept, change by change (`revise` in
`lib/localStore.ts`), and a record that another tab has forgotten stays gone. The tabs take turns with a
Web Lock for each record, which no change waits for. Every place a tab has is right, so the choice cannot
put the write over something newer. It decides whether a page that opens offline can show the write.

- In one log the later place wins, as the saved rows may be that far along.
- Offsets of two logs cannot be compared. The place in the log of the saved rows wins, since a page can
  use no other. The tab asks the device which log that is and compares once more, and asks again if
  another tab has changed the record meanwhile. If it is neither, or the device does not say, what is
  kept stays. The rows are in another database, so another log's can be saved in between. Any tab that
  still reads the log then puts that right as it goes on.
- Any place wins over none.

A tab can lose track of a write without having seen it stream, as when it goes on from rows that another
tab saved. It then leaves a record in which another tab has kept a later place, or one in another log
(`isFurther`). That tab forgets it once the rows are saved, or else the next page that finds rows past it.
So does that page if each of two tabs had the later place of another change of the write, and neither
saw its own stream.

The place is not known (`sentAt` is null) for a write sent before the device has read anything, as
right after signing in. The first snapshot settles it: Electric says which transactions a snapshot
has, so the page forgets the write if it is in there, and otherwise gives it the snapshot's place once
that is saved, since it is newer. A log that starts again is read the same way, and the reset that
Electric's collection saves when a log is given up on still names the place of the rows from it
(`savedAt`). A page that finds a record whose place among the saved rows is not known goes by the row.
One that is not there shows, so that a new task does not vanish before the first sync. One that is
there stands, since it may be newer than the write, and the record is dropped. That takes rows saved in
the meantime, by another tab or by a page that closed before it could note the place, and an edit can
then be off the screen until the device syncs. Had the row been deleted for good in those moments, it
would show until the stream has caught up without it. Earlier builds kept the same null and dropped the
record as they opened. Those left on a device are read by these rules, and an older build still reads
what this one saves.

Nothing can be edited before that: a page that finds such records loads only once the device has
given their rows, however slow it is, or the server has answered instead. Only a database that has
answered nothing for 10 seconds ends the wait: the page then opens without rows. A queued write holds the
whole row as its page had it, so it also gets the fields a taken one set, on the device too. When
the server refuses it, those are what its row goes back to. A change the server makes beside another,
such as taking the flag from the previous default status, may not happen there, so it shows only
until the stream goes on. Taken writes do not count as unsynced changes when signing out, which
deletes them with the outbox. Neither they nor queued writes are stored once an account is signing
out, since that could make its deleted outbox anew.

That needs every transaction the server names to stream. A change whose own never does ends when a
later one of this device to the same row streams. Until then it shows over what other devices change,
for up to half a minute. Throw relies on Electric for it not to happen. A project or status set to
the value it has already answers a real id, not `{ txid: null }`, so that an edit whose first
response was lost is still kept. Electric (measured on 1.8.1) streams every `UPDATE` in a shape whose
filter has a subquery, as the `workspace_members` one, even one that changes nothing. In a shape
filtered by `user_id` alone it leaves out one that changes no synced column, so reminders, comment
reads and notifications answer null for those. An Electric upgrade, or a change to a shape's filter,
must pass the tests in `e2e/taken-changes.spec.ts` for changes that the server had already.

**A change whose answer was lost is kept too.** It is sent again, and the server finds that it has it.
It names the transaction that made the change (`appliedTxid`), and the device keeps the change as
taken by that one. It has to know more than for a change that was just made: this page or an earlier
one may have streamed that transaction already, and newer ones after it. So each queued write holds how
far the logs had been read before its first try (`places` in its metadata), and shows only over rows
saved no further along than that. The place is taken as the write is made, and once more as this page
first sends it, since the writes before it can stream in between. That way the outbox has one also when
the page closes in the middle of the first try. Nothing waits for such a transaction to stream, which
would hold up the writes after it. What the server refused of a task's change is named again as well,
and stays out.

The transaction is the `xmin` of a row (`lib/lastWriter.ts`). For a new or edited task it is the entry in
`task_activity` that marks the change as made, and for a new project, which comes with its statuses, the
one in `structure_activity`. Nothing writes those of a device later (merging two agents does so to theirs,
whose tools do not use it). A task's own row and its secondary tags stream apart, so each has its own
field, and the entry says which of them changed. For a comment, reaction, relation, tag, status,
workspace, reminder or renamed file it is the row itself, whose last writer may be someone else by then.
That one streams too, and the row has the change, or something newer, from then on.

- A row written inside a savepoint would have a number that never streams. No route uses one, and
  `replays.integration.test.ts` compares each answer with that of the first try.
- Where the shape leaves out a write that changes no synced column, so would a row last written by one.
  Only a new time zone does that, as a reminder's `fire_at` is not synced. It writes the reminder
  settings in the same transaction, so a reminder that follows the user's zone names none when the
  settings were written no earlier than it.
- Freezing a row keeps its `xmin`.
- A restored row has that of the restore, which empties the tables and so makes Electric start a new log.
  The first snapshot of that has the transaction, and settles the change.
- Should a transaction never stream all the same, the change ends 30 seconds after the stream has
  caught up.

No transaction is named for:

- a deletion, as the row that could tell is gone;
- a reaction or relation that the server has under another id, as no row with this one's will stream;
- a snooze that was over when it arrived, which may never have been set;
- read marks, one of which can cover rows of several writers, and which only move forward;
- files as they are announced, uploaded and restored, and a snooze from a notification, none of which go
  through the outbox.

It may stream late, though. Postgres 17.12 can miss the wakeup for a commit and hold back all that
follows for every shape, until the next write or Electric's next status update, every 20 seconds by
default. The server wakes it after its own writes (`db/walNudge.ts`, THR-333), but clients also meet
servers from before that. So the two limits after which a write is no longer waited for,
`SYNC_WAIT_MS` and `GIVE_UP_MS`, stay well above 20 seconds. Given up sooner, a change could go back
to the older row while the app is open, and the next edit could start from it.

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
it streams back, so a tab that takes over does not send it again over something newer. A tab
that opens beside it while the outbox holds writes counts them as unsent too, and looks in it every
second until it is empty.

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
- A page in the background streams nothing, so it does not notice that the server is back. If it has the
  outbox, what waits there goes out at the outbox's own next try, or when the page is shown.
- Some cases of taken writes are accepted. If the page closes between the server's answer and the move
  to `taken:`, the write is sent again, and one of several requests from its start if the page
  closes while they are being sent. One that is replayed and answered without an `appliedTxid` is not
  kept, since nothing says where in the log it is: those listed above, and every change on a server up to
  v0.5.4. Nor is an edit that was queued by an app up to v0.5.4, or one whose log another tab has saved
  more of since: the saved rows may have it, and something newer. All of them are right again once the
  device syncs. The same goes for a change that several tabs follow when one runs a build from before
  places were compared, as that one still sets the place back. It also goes for one that a page forgot
  between another tab's save of the rows and of its place, as it opened or went on from those rows: that
  tab does not bring the record back, since it cannot tell why it is gone. And it goes for one whose tab
  closes while another that is busy has its lock. An older build takes no lock, so one that it forgets
  while a newer tab compares it can come back, until that tab or the next page finds rows past it. It
  neither sends nor loses them, but does not show them offline, and counts them as unsynced when signing
  out. Two open tabs that edit the same comment at once still race: the later save wins. Postgres numbers
  transactions as they start, so of two at once the lower can be committed last. Its change is then not
  shown until it streams too, a moment after the other.
- If a database that was silent for 10 seconds offline answers after all, its rows show a moment before
  the taken writes do. An edit begun in that moment starts from the older text.
- Electric's client can also go back to a log's start without a 409 in a page that did not go on from saved
  rows, or that has taken all rows since. No snapshot is taken then. A row that was deleted between the two
  readings stays on the screen until a reload. During a first download in several parts it is saved too, and
  stays until all rows are taken again. That takes answers that bring the client no further, as from a proxy
  that keeps old ones.
- After a save that failed, a tab saves no more of that collection until it starts again, takes a
  snapshot, or another tab catches up.
- A tab still open on a build from before saves were ordered saves without regard to the order, and
  can leave the device's rows behind their offset. Such a row is right again once it changes.

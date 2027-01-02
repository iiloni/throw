# 0016: Several accounts on one device

Status: accepted (2026-11-25)

## Context

A device held one session. Someone with two accounts on a server (their own and a shared
team one, say) had to sign out to reach the other, and signing out deletes that account's
copy of its data and any change that has not synced (ADR 0002). Catch solved the same
problem in its ADR 0019; Throw ports that design, without Catch's reminders, push
subscriptions, attachments or link capture, which Throw does not have.

## Decisions

**The device keeps a list of sessions.** `lib/auth.ts` stores every signed-in account's user
and bearer token under `throw-accounts`. The session in use stays under the keys it always had
(`throw-auth-token`, `throw-user`), so a session from an older build is simply the list's first
entry, and an older build still finds its session after a downgrade. Signing in adds to the
list and makes the new account the one in use; signing in again as a listed account replaces
its token. The server is not involved: each account has an ordinary Better Auth session, and
no request, response or shape changes.

**Switching is a full page load.** Collections open one user's database when the module loads
(ADR 0002), so `switchAccount` in `lib/accounts.ts` changes the session in use and loads the
app again, as signing in does. Each account already had its own database (`throw-<id>`),
outbox (`throw-outbox-<id>`, with its Web Locks leader of the same name) and per-user state on
the device: remembered navigation (`throw-navigation-<id>`), description and comment drafts
and dismissed refusal notices, all keyed by user id. The other accounts' stay untouched.

**A tab shows one account, and tabs can show different ones.** A tab remembers its account in
`sessionStorage` (`throw-tab-account`), so it keeps it across reloads while another tab
switches. The session in use on the device is only where a new tab starts: the account last
switched to or signed in. Two tabs on two accounts sync side by side; two tabs on one account
share its database and outbox leader as before. The Android app is one tab.

**The address says whose page it is.** While several accounts are signed in, a browser's
addresses start with the account's number on the device: `/u/2/w/<id>/p/<id>`,
`/u/2/settings/account`. So a bookmark, a copied address or a link opened in a new tab leads to
the same account's page, whatever the tab or the device was last showing. `lib/auth.ts` reads
the number when the page loads, before anything asks whose page it is, and the router takes
any number off the addresses it reads and puts the page's on those it writes
(`routerRewrite`, passed to `createRouter` in `main.tsx`), so routes and links never mention
it. Only a full page load to another account has to: `accountPath` builds its address, and
`pagePath` that of a plain `<a href>` within this one (the desktop rail's links, which a
middle-click opens in a new tab).

- Numbers are per device, from 1, given in the order accounts first signed in here
  (`throw-account-numbers`). A number is kept after a sign-out, so an account that signs in
  again gets the number its bookmarks name and its old place in the list.
- `reorderAccounts` puts the accounts in order and renumbers their addresses after it, as
  Catch's does; a signed-out account keeps its number unless one signed in took it. Open tabs
  follow their account to its new number without loading (`followAccountNumber`, on the
  storage event in other tabs). The switcher that calls it is not built yet.
- An address with no number means the tab's account, or for a new tab the one last used. It
  gains the number when the page loads with several accounts or when another tab adds the
  second account. With one account,
  addresses stay as they were: there is nobody to tell apart, and an existing bookmark or the
  installed app's start address needs no number.
- An address whose number belongs to nobody signed in goes to the sign-in page, keeping the
  page asked for. Whoever signs in is taken to that page as themselves.
- The Android app has no address bar and keeps its addresses without numbers.

**A page belongs to the account it loaded for.** `getAuthToken` and `getSignedInUser` answer
for that account until the page loads again, whatever the tab or the device has since moved
to: another signing in from the sign-in page, a switch, or the next account after a sign-out.
Otherwise a page would send one account's queued writes with another's token in the moment
before it reloads. A page whose account has signed out has no session at all. A tab that sees
its account signed out in another tab leaves for another account or the sign-in page
(`followAccountChanges`, from `routes/_app.tsx`), waiting first for any held draft
(`holdUpdateReload`) to close. If the account has signed in again by then, the page loads again all
the same, once what the draft became is stored: its outbox and database were deleted with the old session. The write path checks the removal
marker (`lib/signOutMark.ts`) before starting a
transaction, including while another tab is waiting for the server to sign out. No tab sends a change
(ADR 0002) or a file (ADR 0025) of a marked account either. The tab also deletes the account's database if the tab that signed
it out could not, because this one had it open (`throw-account-removed:<id>`). If it closes before
it can, the marker stays, and the next start of the app deletes the database (`finishSignOuts`). That
start can come before the browser has let go of the closed tab's files, so it tries again for two
seconds. Before each try it checks that the account has not signed in again. A page that signs another
account out does the same, since it does not load again.

**A sign-out cut short is dropped, not finished.** If the tab that signs an account out closes
midway, the account is still signed in, and its marker would refuse every change. The sign-out
holds a Web Lock while it runs. A page of that account waits for the lock, whether it is open or
loads later, and removes the marker if the account is still listed. If notifications were on, it
also subscribes the browser to push again, as the sign-out may have got as far as dropping that
(`resumePush`), or turns the Android app's reminders on again. Without Web Locks (plain HTTP) it
allows 30 seconds for the sign-out instead.
Finishing the sign-out would delete the account's queued changes with nobody there to ask. The
cost is that the account stays on the device until it is signed out again; if the server had
already ended the session, the app asks to sign in again.

**An older build's sign-out is noticed.** A build from before the list changes only the
session keys. `throw-active-account` records whose session this build last put in use; when
the keys no longer hold it, that account is dropped from the list rather than left there with
a session that has ended.

**Only accounts open in a tab sync.** Their outboxes send and their shapes stream. An account
open in no tab keeps its queued changes on the device until it is switched to.

**Signing out removes one account.** For the account in use (`signOutCurrentAccount`, from
Settings > Account) it is what it was, then the device carries on as the next account, or goes
to sign-in when none is left. For another account, `signOutAccount` ends its session with its
own token and deletes its database, outbox and per-user state without opening them. Both
warn first about changes that have not synced. `unsyncedChanges` reads the outbox's store, since
the account may be open in no tab, or another tab may keep its outbox. It also counts files that wait
to be sent, and those of a saved share that are not on their task yet. A store that cannot be
read is a reason to ask too, and the question then says so instead of giving a number. The server
gets five seconds in all to drop the browser's push subscription and end the session, then the
device forgets the account; the request to end it goes on in the background. A push subscription
the server was not told about in time is dropped by the browser, which gets one second more. One that
another tab has renewed meanwhile for the accounts that stay is left alone: right before it unsubscribes,
the sign-out reads in the device's record of the subscription's owners whether it still rings for the
account that leaves. It deletes that record only if no other tab has written a new one since. The
device's database gets five seconds to close, or on Android to be deleted. One that takes longer is
left to the next start of the app (`finishSignOuts`).

**A sign-in does not wait for good for a tab that is stuck.** An account can sign in again in one tab
while another still deletes its data. Both hold the account's lock (`withAccountStorage`), so the sign-in
waits (`storeSession` in `lib/signOutMark.ts`). Its button says "Finishing sign-out…" meanwhile. After 20
seconds, longer than a sign-out takes, it takes the lock from that tab (`withLock`), as does whoever else
waits for one of the account's locks. So nothing waits for the stuck tab twice, and the account can be signed
out again too.

- It takes the marker away first, and stores the new session a second later. A tab that is late to hear of
  that can only delete what is old. The tab that signs in may have slept in that second itself, so it first
  lets in what others did (`hearOthers`, below), or it could store an old list of accounts over a newer one.
- Whoever deletes looks for the marker before each step (`stillMarked`), and deletes nothing more once it is
  gone. If its last look is more than two seconds old, the tab may just have woken up, so it gives other tabs'
  changes a second to arrive first. That makes a sign-out a second longer when the server is slow to answer.
  The browser can be late with every timer of a hidden tab, so it waits three times at most before it looks.
  If more than a second has passed since its last look, or since its last wait began, a new session can be stored
  by now. So it first asks the browser for a Web Lock (`hearOthers`), which adds no timer: one that is overdue as
  a tab wakes can run before the tab hears of what others did. In Chromium the browser's answer came after that
  each time it was measured, though no standard promises it.
  A count of the changes that was stuck asks its user again.
- So does whoever takes the account off the browser's notifications (`stopRinging` in `lib/push.ts`), which
  can be the new session's by then. It looks every second while it waits, so that a server that does not
  answer makes no sign-out longer.
- A tab that has closed its database gives up its turn to save too (`inTurn` in `lib/localStore.ts`), also in
  the middle of a read or a save, which then never ends. Its database can save nothing more by then. The new
  session would otherwise wait for that collection's rows until the stuck tab is closed.
- The same goes for a sign-out that has not begun to delete, as while it asks the server: the sign-in takes
  the marker, which calls the sign-out off. The old session still ends on the server.
- Without Web Locks nothing says that a tab is deleting, so the sign-in waits for that second only.
  Nor can a tab that wakes late ask for one, so it can still go by the old marker.
- A limit alone was not enough: a tab that woke later would have deleted the new session and its data.
- What is left: if the page that signs in closes within that second, it has not signed in, and what the
  sign-out had yet to delete stays on the device until the account signs out again. A step that a stuck tab
  had already begun cannot be called back either. One that is stuck while it changes the browser's
  notifications keeps other tabs from changing them until it is closed (`inTurn` in `lib/push.ts`).

**What is lost is counted again.** Another tab can save a change while the question is open. So once a
sign-out is confirmed, the changes are counted again after no tab can save any more (`countHeld` in
`lib/signOutMark.ts`). If there are no more than its user agreed to lose, it goes on. If there are more,
or they cannot be counted, nothing has happened yet and the same question asks again with the new number.
That is also so when nothing was asked before, as there were none.

- The marker says `counting` meanwhile, which holds changes as signing out does. Nobody has agreed to
  lose those yet, so nothing may delete or finish then. While it asks again there is no marker, and tabs
  save and send as usual.
- A marker can take up to a second to reach another tab. So each tab holds a shared Web Lock while it can
  save (`tellWhenHeld`). It lets go once it has heard of the marker and stored what it was saving, files
  included. The count waits for that: a few milliseconds, or a second at most for a tab that does not
  answer. A tab can be as late to hear that a count is over, so the next one in the same tab begins a
  second after the last at the earliest.
- A device that does not say within five seconds how many there are counts as one that cannot be read, so
  that a store which hangs does not keep every tab from saving.
- If the tab closes during a count, the marker is taken off as for a sign-out that was cut short. Until
  then, about a second after a page notices, the account's pages refuse changes. Without Web Locks that
  takes 30 seconds.

What is left:

- A change of a tab that has still not heard of the marker after that second is not counted, and can still
  be sent. In a browser without Web Locks, so is one saved in the moment before the marker arrives.
- A tab without the outbox sends its changes directly and keeps them in no queue, so one that it is still
  sending after that second is not counted.
- Changes are counted, not told apart: when one was sent and another made, the number is the same and
  nobody is asked.
- A request that has already left cannot be called back. The server may still take that one change.
- Settings that go to the server outside the outbox, such as the default snooze, are held with the rest but
  not counted. A comment that is marked as read during a count is marked at the next visit instead.
- What a user does directly with the server, such as making an access token, fails while the account is
  held.

**An expired session keeps its data and leaves the others signed in.** The sync indicator's
"sign in again" (ADR 0002) forgets only the page's account and returns to its page once the
same account signs in.

**The sign-in page adds an account.** Reached while another is signed in, it shows "Back to
your tasks", and a sign-in there adds to the list and loads the new account's page. The
desktop rail, phone project switcher and Account settings share an account list built on
these helpers. The rail and phone avatars also switch accounts by swipe in list order.

## Compatibility

No request or shape changes, and the API protocol is unchanged. Old clients and new servers
are unaffected: each account's session is ordinary. A downgraded build finds the account in
use under its old keys; the other accounts' sessions and data stay on the device, unused,
until a newer build runs again.

## Consequences

- Preferences that were per device stay per device: theme, app icon, board settings and rail
  widths.
- The session cookie Better Auth leaves in a browser is the last account to sign in, so nothing
  goes by it. The server reads a session only from the bearer token (`hooks.before` in
  `auth.ts`), and a request without a token takes no cookies along (`credentialsFor` in
  `lib/compatibility.ts`, `onRequest` in `lib/auth.ts`), since an older server answers for the
  cookie's account. Beside a token cookies are still sent: MCP consent needs its own (ADR 0014),
  and so does a proxy with a sign-in page.
- A bookmark saved while one account was signed in has no number, and opens whichever account
  was last used once there are several. A numbered address means a different account, or
  nobody, on another device.
- Code that reads `window.location.pathname` sees the number. Compare `currentPath()` instead,
  and build an absolute link outside the router with `pagePath`.
- The ids of accounts that signed out stay on the device with their numbers.

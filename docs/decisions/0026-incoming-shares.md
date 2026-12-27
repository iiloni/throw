# 0026: Sharing from other apps

Status: accepted (2026-12-26)

## Context

Text and links from other apps should become tasks without copying and pasting. Catch takes shares
already (Catch ADR 0014) and saves most of them as notes at once. A Throw task needs a project, and
only the person sharing knows which one.

## Decisions

**A share fills in the capture window.** It opens with the title that was sent, or else the first
line, and with the rest and every link in the description. Nothing is created until it is saved. The
project last opened is chosen, and another one of the workspace can be. This is the shell's capture
window on every page and layout, since a phone board's own capture card has no project to choose.

**Two ways in, one inbox.** Android's share menu lists the Android app through `SEND` filters on the
launcher aliases, so it shows the icon the person chose. `IncomingSharesPlugin` keeps a share in the
app's private files until the page has it. The installed web app has a `share_target` in the manifest
of every icon. Its service worker stores the form and answers with a redirect to `/share?id=…`, so
this works offline and the text stays out of addresses. Should the app have lost its worker, the
server answers with a page that asks to share again. Both end in `throw-incoming-shares`, an
IndexedDB database that needs no account.

**A share belongs to one account.** It goes to the account in use when it arrives. If a session has
just ended and the sign-in page asks for that account, it goes to that one, and waits for it. If nobody uses the app, it
goes to whoever signs in next. It never changes hands after that. Signing out deletes the account's
shares, and any that no page had taken yet.

**A share becomes one task at most.** The share's id is made when it arrives and is the task's id
too, so saving it twice makes the same task. The share is let go of only once the task is in the
outbox or on the server. It leaves a receipt without its content, so a repeated delivery or a reload
does not show it again. Closing the window in any way is canceling, and leaves the same receipt. A Web
Lock lets one tab at a time show a share.

**Android's own repeats are dropped.** Android keeps the intent that started a task, and hands it to
the app again when it restores the activity or opens it from Recents. `MainActivity` replaces such a
share with an ordinary start. `IncomingSharesPlugin` takes a share out of its intent, as Capacitor hands
plugins the intent of a start twice.

**Files are listed at once and arrive behind the window.** Many videos take a while to copy, and a
blank screen would look broken. A share is stored first with its files' names. Their bytes follow one
by one, each in a record of its own beside the shares, so that claiming or changing a share copies
none of them. The window lists what still comes and saves once all of it is there. On Android the
plugin copies them off the UI thread, and the WebView streams each into the inbox, so no file crosses
the bridge as text. The page reads each stream in pieces instead of calling
`response.blob()`: the WebView's blobs share a store of about 6% of the phone's disk, which is
emptied only by garbage collections, and a whole file read that way causes none. In the web app the service worker stores them after its redirect, under a Web
Lock. A page that gets that lock knows that nothing more comes.

**A file is attached once.** Its id is made when it arrives and is the attachment's id too. Saving
first stores the task, then attaches the files one after the other and takes each out of the share.
An app that is closed anywhere in between goes on at its next start: the task's id says that it was
saved, and an id that is an attachment already adds nothing. A file that the device had no room to
attach stays in the share and is tried again at the next two starts, as it can be the only copy. The
upload queue has the files from there ([0025](0025-attachments.md)), so this works offline.

**Shared files are not trusted.** Only `content:` addresses are read, and none of Throw's own
providers, which could reach its private files. A name loses its path, control characters and those
that turn text around. An announced size only refuses early; what counts is what was copied. A share
holds up to 20 files of 1 GiB, and copying stops at that size, or when the phone would be left with
less than 200 MB. The server's own, usually lower, limit is checked in the window. A file that is
refused or cut off is left out with its reason, and the rest is kept.

**Nothing stays behind.** Canceling, leaving a file out and signing out delete the bytes with their
record. The plugin asks the inbox before it goes on copying, and remembers that the inbox had a
share, so one that was cleared by a sign-out does not come back for the next account. A file of
which nothing came for two minutes counts as cut off, and holds up no other once it is left out. After
a kill, half a file is deleted at the next start and reported as not sent.

**What was shared is plain text.** Control characters go, the text is cut at 20,000 characters, and
only `http` and `https` addresses become links. Throw opens or fetches nothing until the task is saved.
Then the server may preview its links, as for any task (ADR 0020). `/share` shows only its own error
messages, never one from the address.

## Left out

- Another workspace's projects. The window lists those of the open workspace.
- iOS, which has no share target for web apps.

## Compatibility

No request, shape or stored task changes, and an older server needs none. One that takes no files gets
the text alone, and the window says so. Shares stored before files came open as they did: the
database keeps its version, and what is new has defaults. A share that is not yet saved is only on its
device.

## Consequences

- A shared file is on the device up to three times for a moment: the plugin's copy, the inbox's and
  the upload queue's. Copying leaves room for that.
- A link that comes with only a picture is taken without it. Browsers add one of the page for the
  share menu to show.

## Verification

Unit tests cover the inbox, the split into title and description, accounts, repeated delivery and the
Android side. `e2e/sharing.spec.ts` covers the rest in the app. The development server has no service
worker, so its last test runs only against the production build that CI uses: see [the map](../code/sharing.md#testing).

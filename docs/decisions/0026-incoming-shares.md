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
IndexedDB database that needs no account. Its records are Catch's, `files` included, which is always
empty until Throw takes files.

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

**What was shared is plain text.** Control characters go, the text is cut at 20,000 characters, and
only `http` and `https` addresses become links. Throw opens or fetches nothing until the task is saved.
Then the server may preview its links, as for any task (ADR 0020). `/share` shows only its own error
messages, never one from the address.

## Left out

- Files, which come next. The Android filters and the manifest offer Throw for text only.
- Another workspace's projects. The window lists those of the open workspace.
- iOS, which has no share target for web apps.

## Compatibility

No request, shape or stored task changes, and an older server needs none. A share that is not yet
saved is only on its device.

## Verification

Unit tests cover the inbox, the split into title and description, accounts, repeated delivery and the
Android side. `e2e/sharing.spec.ts` covers the rest in the app. The development server has no service
worker, so its last test needs a production build: see [the map](../code/sharing.md#testing).

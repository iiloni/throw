# Attachments: where the code is

A map of files on tasks and comments. [The index](README.md) says how paths are shortened;
`attachments/…` is in `apps/server/src`. What the user sees is in [the spec](../spec.md#files).

Decision: [ADR 0025](../decisions/0025-attachments.md). Fields and rules:
[data model](../data-model.md#attachment). Settings: [deployment](../deployment.md#attachments).

## The server

- `packages/shared/src/attachments.ts`: the synced row, requests, answers and refusal codes, and
  which media types are an image, a video or audio.
- `routes/attachments.ts`: the API. `attachmentContentRoutes` serves files and is mounted ahead of
  the protocol and session checks in `app.ts`. An upload is also exempt there from the JSON limit, and
  `discardUnread` reads the rest of one that is refused, so its device sees why.
- `attachments/writes.ts`: every change to a row, with its membership check, quota and locks. Start
  here. A file moves on disk only while its advisory lock (`lockFile`) is held.
- `attachments/storage.ts`: the directory: names, whether it lasts, receiving, setting aside,
  bringing back, and listing for backups.
- `attachments/media.ts`: sharp and FFmpeg. `viewMedia` makes what agents are shown. `previews.ts`
  makes a lost preview again.
- `attachments/access.ts` and `response.ts`: signed links, and how a file is served.
- `mcp/attachments.ts`: the MCP tool `get_attachment` ([ADR 0014](../decisions/0014-mcp-server.md#attachments)).
  `get_task` lists files in `mcp/read.ts`.
- `attachments/cleanup.ts`: the hourly sweep. It skips while a backup or restore runs.
- `lib/lastingDir.ts`: whether a directory outlives the container, for backups too.

`backups/archive.ts` and `operations.ts` copy originals in and out. The dump comes first and the
files are listed after it, so none that it names is missed. A restore puts files in place, and takes
back what it needs from `.removed/`, before it replaces the rows: whenever it is stopped, the rows
that are there have their files.

Tests: `attachments/*.test.ts`, `mcp/attachments.integration.test.ts`, `backups/operations.integration.test.ts` and
`scripts/production-smoke.mjs`, which also starts the image without the volume.

## The device

All in `apps/web/src/lib`:

- `attachments.ts`: what components use, and only this. It joins the synced rows with this device's
  uploads, and `watchAttachments` (called in `routes/_app.tsx`) runs the queue and the sweep.
- `uploadQueue.ts`: what to send, what each answer means, and when to try again. Start here for a file
  that does not arrive.
- `attachmentStore.ts`: the `throw-files-<user id>` database: entries, copies and the sweep.
- `attachmentUrls.ts`: finds something to show, from a local copy or a signed link, and keeps previews.
- `uploadFetch.ts`: a `fetch` that reports how much was sent.
- `collections.ts` has the rows and the outbox's part (rename and remove of a sent file), `api.ts` the
  requests, `compatibility.ts` the two capabilities. `deleteOutbox` in `localStore.ts` deletes the files
  on every way of signing out, and `unsyncedChanges` in `accounts.ts` counts those that wait. While an
  account signs out, `isHeld` in the queue's and `heldRemovals.ts`' context keeps files and removals back.

### Building on it

- `useAttachmentsSupport()` (`compatibility.ts`): whether the server takes files now. Offer adding only
  then. `useAttachmentsRefused()`: whether it has said that it does not, for files that are here already.
- `useTaskAttachments(taskId)`: `{ attachments, isLoading }`, with the files of the task's comments.
  `commentId` says which. After a comment is deleted its files stay in it until their rows go, so show
  them under comments that exist. `upload` is null for a file with nothing left to send here.
  Otherwise its `state` is `waiting` (with a `reason`), `uploading` (with `progress`) or `failed` (with
  a `code` and the server's `message`).
- `acceptFiles` and `addFiles` (`attachFiles.ts`) add files that were picked, and tell the user of those
  that were refused. They ask `attachmentLimits.ts` first, so that one that is too large is refused at
  once. Without an answer in time the server decides.
- `addFiles` takes ids for files that may be added twice, as those of a share are after the app was
  closed ([sharing](sharing.md)). An id that is an attachment already adds nothing.
- `renameAttachment(id, name)`, `retryAttachment(id)` and `removeAttachmentWithUndo(file)`.
  `removeAttachment(id)` removes at once, with no way back.
- `useAttachmentSource(file, 'preview' | 'original')`: `{ url, state, retry }`. Call `retry` from the
  element's `onError`, as a link lasts an hour. To save a file, add `&download=true` to a link, not to a
  `blob:` address. The Android app hands links to the phone's browser, which cannot read a `blob:`
  address, so it uses `findAttachmentLink`.
- The hooks do not check who may change a file. Only a comment's author can, for a file on a comment.
- HEIC photos have no preview, and most browsers cannot draw them. `pickFiles.ts` has an iPhone convert
  them. From Android they arrive as they are, and show as a card.
- Never insert into `attachmentsCollection`, put bytes in the outbox or open the database elsewhere.

### Undoing a removal

`heldRemovals.ts` holds a removal in local storage while Undo is offered, and only then makes it. One
that is queued cannot be taken back: an upload's bytes go at once, and the outbox may have sent it.
Held, it hides the file in every tab, works offline and outlives a reload; whichever page is open once
it is due makes it. `unsyncedChanges` counts those that are held.

Tests: `uploadQueue.test.ts`, `heldRemovals.test.ts`, `attachmentLimits.test.ts`, `pickFiles.test.ts`,
`attachments.test.ts` and `e2e/attachments.spec.ts`, which drives the
actions in a page.

## The components

All in `components/TaskFiles/`, for the task view and its comments:

- `TaskFiles.tsx`: `TaskFiles`, a task's section, and `FileList`, the thumbnails and cards of a task or a
  comment. `TaskDetails.tsx` places the section in the side column and inline
  ([ADR 0012](../decisions/0012-task-side-column.md)).
- `openAttachment.ts`: what opening and saving do. Every thumbnail and card goes through
  `openAttachment(file, files)`, with the files of the same list to page between.
- `AttachButton.tsx`: the "+" and the composer's paperclip, and `AttachPanel`, the dock's choice of
  picker on a touch screen. `lib/pickFiles.ts` opens the pickers.
- `useFileTarget.ts`: files dropped or pasted. The innermost element marked `data-file-target` gets
  them, so a comment's composer takes them before its task. The text editor never sees them.
  `DropVeil.tsx` shows where they go.
- `StagedFiles.tsx`: lists files that are not attached yet, for a comment and for the capture window of
  a [share](sharing.md). `lib/stagedFiles.ts` has those of a comment that is not posted yet. They are in
  memory only, and hold an update's reload.
- `RenameFile.tsx`: a panel of the task's dock, so it is the drawer on a phone.

Tests: `*.test.ts(x)` beside them, and `e2e/task-files.spec.ts` in both layouts.

## The viewer

In `components/MediaViewer/`, after Catch's viewer:

- `viewer.ts`: the store that says which file is open, and `viewableFiles`, which decides what is paged
  between and in which order.
- `MediaViewer.tsx`: `MediaViewerHost` is in `routes/_app.tsx`, outside the task's React tree, so no
  gesture or key reaches the drawer or the board. It follows the list by the task and comment of the
  opened file, and closes when the address turns to another task. `AppShell/useShareCapture.ts` closes
  it for a share, whose window would be under it. `MediaViewer` has the bars, the keys and the paging: each
  file has a slot on a track that moves, so a list that changes moves nothing.
- `Slides.tsx`: a photo, and a player. Only the current one asks for the original. Its neighbours show
  their previews. `useReload.ts` asks for a new link once before it says that a file has failed.
- `useStageGestures.ts`: what fingers and the mouse do. `usePhotoZoom.ts` moves a photo, and
  `transform.ts` has the geometry.
- It lies above every page layer (`z-[72]`) and below hints and menus. `useDarkSystemBars`
  (`lib/systemBars.ts`) keeps Android's status icons light over it, and `on-black` in `styles.css` its
  own colors dark. A token that it starts to use has to be added there.

Tests: `*.test.ts(x)` beside them, and `e2e/media-viewer.spec.ts` in both layouts.

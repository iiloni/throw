# 0025: Attachments

Status: accepted (2026-12-26)

## Context

Tasks and comments need files: screenshots, recordings, logs. Catch already keeps files on its
server (Catch ADR 0010). Throw takes that design with three differences: files belong to a
workspace rather than to a user, agents' output will need links that return a video's exact bytes,
and Throw already runs on servers whose Compose files know nothing of files.

The first decisions below are the server's. [On the device](#on-the-device) has how devices sync, keep
and send files. How the app shows them comes after that.

## Decisions

**A row and a file.** `attachments` holds what a file is and belongs to a task, or to a comment on
it. The bytes stay out of Postgres, Electric and the outbox. They live in `ATTACHMENTS_DIR` under
the row's id: the original as it was sent, never changed, and a WebP preview that can always be made
again. Object storage, resumable uploads and transcoding are left out.

**Two requests.** `POST /api/attachments` announces a file with an id the device made, and
`PUT /api/attachments/:id/content` sends its bytes. The row is `pending` until every announced
byte is on disk. Repeating either changes nothing and answers `txid: null` with the file's state.

**Removing leaves a tombstone.** The row stays with `deleted_at`, so a device that repeats an old
create or upload cannot bring the file back. Purging a task, comment, project or workspace deletes
the rows with it, and repeating a create then answers 404.

**Files are set aside for a week, not deleted.** A removed file, or one whose row was purged, moves
to `.removed/`. That allows undo, makes the hourly sweep safe, and lets a backup of the database
alone be restored after a bad update without losing what was removed since. A file announced but
never sent is forgotten after 30 days, without a tombstone, so its device can start over.

**Never in the container's own disk.** Inside a container the server takes files only when
`ATTACHMENTS_DIR` is on a mounted volume. Otherwise it starts and works as before, logs why,
advertises `attachments: false` and answers uploads with 503 `NO_STORAGE`. Falling back to the
backups volume was rejected: files would then share a disk, and a fate, with their own backups.

**Every request checks membership.** All members read a workspace's files. Any member can rename or
remove a file on a task. Only a comment's author can change its files, as with its text. Only the
person who announced a file can send its bytes.

**Links are tickets.** An `<img>`, a `<video>` or an agent's download cannot send a session.
`POST /api/attachments/access` returns links signed for one user and one file, valid for an hour. Each
request looks that user up in the workspace again, so leaving it ends their links at once. A link
that MCP's `get_attachment` gives an agent also names the agent and its token, and ends with their
access ([0014](0014-mcp-server.md#attachments)).
`GET /api/attachments/:id/content` is therefore mounted ahead of the protocol and session checks
([0003](0003-api-compatibility.md)). It answers range requests.

**An upload never runs as a page.** Only a fixed list of image, video and audio types is shown in
place. Everything else, SVG, HTML and PDF included, is `application/octet-stream` with
`Content-Disposition: attachment`. All of it carries `nosniff` and a `sandbox` policy.

**Media is processed within limits.** sharp decodes only JPEG, PNG, WebP, GIF and AVIF, up to 64
megapixels. FFmpeg and ffprobe may open only local files in a list of containers, so a playlist
cannot name other files or addresses, and get neither the server's environment nor more than
1.5 GiB of address space. Each step has ten seconds, and two files are processed at a time. A file
that fails any of this is kept without a preview. Agents' views of a file (`viewMedia`) keep the same
limits, and take one of the two places at most.

**FFmpeg is built from source.** Debian's release has decoder bugs without a fix. The image compiles
the current one with only the demuxers and decoders above, no network and no other encoders. It is
compiled on the builder's CPU for the target's, because emulating arm64 would add about an hour to
each release. `FFMPEG_VERSION` in the Dockerfile is updated by hand.

**Limits** follow Catch: 100 MiB a file, 10 GiB a workspace, every type. All can be changed
([deployment](../deployment.md#attachments)). The server also leaves 512 MiB of the disk free,
as Postgres is often on it.

**Backups hold the originals** ([0011](0011-server-backups.md)). The archive format becomes version 2.
Version 1 still restores. The backups made before an update or a restore hold the database alone:
they are taken often, and neither operation touches files.

### On the device

**Rows sync like any other.** `attachments` is a shape with a membership filter and a column list. It
leaves out rows with `deleted_at`, so a removed file goes from every device. Renaming or removing a
file the server has is an ordinary change in the outbox.

**Bytes have a queue of their own.** The outbox sends in order and tries each change until it is
taken, so a file that a full server refuses would hold up everything after it. A new file goes into an
IndexedDB database per account (`throw-files-<user id>`) instead, with an entry that says what is left
to do. Adding one resolves once both are stored, and the file shows from there: at once, offline and
after a reload. The entry owns the file until the server has it and its row has arrived. Until then a
rename or removal changes the entry, not the outbox.

**Every attempt starts over.** The queue sends both requests each time, which the server allows, so it
need not know how far the last attempt came. It notes that the server may know of a file before the
first request, as the answer can be lost. A file removed after that is also removed there, in the
queue, and its bytes leave the device at once.

**One tab sends.** A Web Lock picks it, and the next tab takes over when it closes, from the start of
the file. Tabs tell each other about changes and progress over a `BroadcastChannel`. One file is sent
at a time, in the order they were added, with `XMLHttpRequest`, as `fetch` reports no progress. An
upload that moves nothing for two minutes counts as a lost connection.

**What went wrong decides what happens next.**

| The server | The file |
| --- | --- |
| Cannot be reached | Waits, and is tried again within a minute or when the connection returns. |
| Fails, or the upload is cut off | Waits longer each time, up to ten minutes, as each try sends the whole file. |
| Has no storage (503, or `attachments: false`) or a full disk (507) | Waits without holding up any other change. |
| Refuses this file (too large, workspace full, type) | Stays with the reason until the user tries again or removes it. |
| Says it was removed | Goes from the device. |
| Does not know its task or comment | Waits while the device still has that, as it may be in the outbox. Goes from the device once the server had it before, or after ten minutes without it. |

Only an answer from the server drops a file the user did not remove. A row or a task that is missing
here proves nothing, as the device may not have caught up.

**Copies.** The device keeps the files it attached, and each preview it has shown. Originals of others
are read through links and not kept. A copy goes when its file does: at the start and after changes, a
sweep deletes those that no entry and no row refers to, once the server's rows have arrived.

**Nothing crosses accounts.** The database, the lock and the channel carry the user's id, and only the
account a page is open in sends. Signing out deletes the database with the account's others
([0016](0016-multiple-accounts.md)), after counting waiting files among the changes that would be lost.
From the moment it is confirmed no file is sent, and one on its way is stopped. If the account stays, the
uploads go on at once, and the stopped one starts again without that counting as a failed try.

**Old and new servers.** `attachmentSync` in `/api/compatibility` says that the server has the shape,
and `attachments` that it can store files now ([0003](0003-api-compatibility.md)). A device asks for
the shape only with the first and sends files only with both. Until then they wait on it. Entries can
outlive an update of the app, so later builds may only add fields to them, with defaults.

## Consequences

- An operator has to add a volume before anyone can attach files.
- Scheduled backups each hold every file, so seven of them take seven times the space.
  `BACKUP_ATTACHMENTS=false` leaves files out for operators who copy the directory themselves.
- An older Throw refuses a version 2 archive as made by a newer version.
- A proxy with its own body limit can refuse a file Throw would take. Cloudflare's is 100 MB on its
  smaller plans.
- HEIC photos get no preview, as sharp's builds leave its decoder out. An iPhone converts them for a
  picker that leaves HEIC out of the formats it names. Elsewhere they show as a plain file: browsers
  other than Safari need a large decoder for them.
- A device's storage can be cleared by the browser, and with it files that were not sent yet, as with
  queued changes.
- A removal waits on the device while it can be undone, since one that is queued cannot be taken back.
- An upload that is cut off starts again from its first byte.
- Attaching or removing a file is not in the activity log, webhooks or the MCP change feed yet.

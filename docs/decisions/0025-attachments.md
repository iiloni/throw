# 0025: Attachments

Status: accepted (2026-12-26)

## Context

Tasks and comments need files: screenshots, recordings, logs. Catch already keeps files on its
server (Catch ADR 0010). Throw takes that design with three differences: files belong to a
workspace rather than to a user, agents' output will need links that return a video's exact bytes,
and Throw already runs on servers whose Compose files know nothing of files.

This covers the server. How devices sync, cache and show attachments comes after it.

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

## Consequences

- An operator has to add a volume before anyone can attach files.
- Scheduled backups each hold every file, so seven of them take seven times the space.
  `BACKUP_ATTACHMENTS=false` leaves files out for operators who copy the directory themselves.
- An older Throw refuses a version 2 archive as made by a newer version.
- A proxy with its own body limit can refuse a file Throw would take. Cloudflare's is 100 MB on its
  smaller plans.
- HEIC photos get no preview, as sharp's builds leave its decoder out. Devices should convert them.
- Attaching or removing a file is not in the activity log, webhooks or the MCP change feed yet.

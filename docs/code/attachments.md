# Attachments: where the code is

A map of files on tasks and comments. [The index](README.md) says how paths are shortened;
`attachments/…` is in `apps/server/src`. Only the server has them so far.

Decision: [ADR 0025](../decisions/0025-attachments.md). Fields and rules:
[data model](../data-model.md#attachment). Settings: [deployment](../deployment.md#attachments).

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
